//! The ledger: what the bot itself saw and sent, game by game, independent of the server's
//! archive. Every frame a client reads goes through [`Ledger::frame`], which records the acked
//! moves and the result and checks, per client view, the rules the wire promises:
//!
//! * `v` strictly increases within one view (a `full` starts a new baseline: after a restart
//!   `v` restarts from the replayed moves);
//! * nothing follows an `end` in a view, and a view sees at most one `end`;
//! * clocks are never negative, the mover's clock never grows by more than the increment and the
//!   other side's clock does not change in a `move`;
//! * every view of a game agrees on the moves and on the result.
//!
//! `epoch` counts server incarnations (the crash scenario bumps it after a SIGKILL); a frame is
//! tagged with the epoch of the connection it was read from, which is what lets the verifier
//! separate the moves acked shortly before a kill (which may legitimately be lost) from the rest.

use std::collections::{BTreeMap, BTreeSet, HashMap};

use serde::{Deserialize, Serialize};

use crate::frames::{Clocks, EndFrame, Frame, Full, MoveFrame, Side, is_end_status};

/// How many violations are kept in full; the total is always counted.
const KEEP_VIOLATIONS: usize = 2_000;

/// The name a bot user gives in its ticket (`full` shows names, the ledger needs ids).
pub fn bot_name(user: u64) -> String {
    format!("p{user}")
}

fn user_of_name(name: &str) -> Option<u64> {
    name.strip_prefix('p')?.parse().ok()
}

/// One broken invariant, precise enough to find the game in the logs.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Violation {
    /// The verification item, `a` to `h` (the numbering of the slice brief; `docs/RUNBOOK.md`
    /// "Load test" lists them).
    pub check: char,
    pub kind: String,
    pub game: Option<String>,
    pub user: Option<u64>,
    pub detail: String,
}

impl Violation {
    pub fn new(check: char, kind: &str, game: Option<&str>, detail: impl Into<String>) -> Self {
        Self {
            check,
            kind: kind.to_owned(),
            game: game.map(str::to_owned),
            user: None,
            detail: detail.into(),
        }
    }

    pub fn user(mut self, user: u64) -> Self {
        self.user = Some(user);
        self
    }
}

impl std::fmt::Display for Violation {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "[{}/{}]", self.check, self.kind)?;
        if let Some(game) = &self.game {
            write!(f, " game {game}")?;
        }
        if let Some(user) = self.user {
            write!(f, " user {user}")?;
        }
        write!(f, ": {}", self.detail)
    }
}

/// The server was stopped at this Unix ms: killed (SIGKILL), or stopped with SIGTERM, which
/// flushes the journal and so loses no acknowledged move.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Kill {
    pub ms: u64,
    pub graceful: bool,
    /// When the server really died, from the bot's own clock: the first socket close it saw at
    /// or after `ms`. A stop sent from outside (`ssh` + `sudo`) takes effect seconds after `ms`;
    /// until then the server still acked moves it never journaled. Absent: `ms` stands in.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub death_ms: Option<u64>,
}

impl Kill {
    /// A stop whose moment is `ms` (no known death).
    pub fn at(ms: u64, graceful: bool) -> Self {
        Self {
            ms,
            graceful,
            death_ms: None,
        }
    }

    /// The moment the server stopped for the verifier: the observed death, else `ms`.
    pub fn bound_ms(&self) -> u64 {
        self.death_ms.map_or(self.ms, |death| death.max(self.ms))
    }
}

/// A burst of unexpected closes is at least this many sockets...
const BURST_MIN: u64 = 20;
/// ...or this share of the sockets open when the kill was sent, whichever is more (and never more
/// than all of them), within [`BURST_WINDOW_MS`].
const BURST_SHARE_PCT: u64 = 5;
const BURST_WINDOW_MS: u64 = 500;
/// How many closes and open-socket samples a ledger keeps (a run produces a few per second at
/// most; a kill closes thousands within a few milliseconds).
const MAX_LOG: usize = 100_000;

/// What the bot saw of its sockets, enough for a later `verify --kill-at-ms T` to find when a
/// server stopped from outside really died.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct CloseLog {
    /// Bot wall clock (Unix ms) of every socket close the bot did not start itself (a close
    /// frame, EOF, reset or read error); a deliberate reconnect or the close at the end of the
    /// run is not here. One entry per socket, so duplicates are real.
    #[serde(default)]
    pub closes: Vec<u64>,
    /// `[Unix ms, sockets open]` about once a second.
    #[serde(default)]
    pub open: Vec<[u64; 2]>,
}

impl CloseLog {
    /// The moment a server stopped at `ms` really died: the first close of the earliest burst of
    /// unexpected closes at or after `ms`. A burst is `max(20, 5 % of the sockets open at ms)`
    /// closes (at most all that were open) within 500 ms; scattered closes of single sockets
    /// are not a death. `None` when there is no such burst.
    pub fn death_after(&self, ms: u64) -> Option<u64> {
        let mut closes = self.closes.clone();
        closes.sort_unstable();
        let open = self
            .open
            .iter()
            .rev()
            .find(|[at, _]| *at <= ms)
            .or(self.open.first())
            .map(|[_, n]| *n);
        let need = match open {
            Some(open) => (open * BURST_SHARE_PCT)
                .div_ceil(100)
                .max(BURST_MIN)
                .min(open),
            None => BURST_MIN,
        }
        .max(1) as usize;
        let from = closes.partition_point(|&close| close < ms);
        (from..closes.len()).find_map(|i| {
            let end = closes.partition_point(|&close| close <= closes[i] + BURST_WINDOW_MS);
            (end - i >= need).then_some(closes[i])
        })
    }
}

/// A move the bot sent.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Sent {
    pub side: Side,
    pub ply: u32,
    pub uci: String,
    pub at_ms: u64,
}

/// A resign, abort or draw command the bot sent.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Action {
    pub side: Side,
    pub kind: String,
    pub at_ms: u64,
}

/// A move the server announced (a `move` frame, or one entry of a `full`).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Ack {
    pub epoch: u32,
    /// Zero-based index of the move in the game.
    pub ply: u32,
    pub uci: String,
    pub v: u32,
    /// Bot wall clock (Unix ms) of the earliest receipt in this epoch. The server sent it no
    /// later than this.
    pub first_ms: u64,
    /// Both clocks after the move; only a `move` frame carries them.
    pub clk: Option<Clocks>,
}

/// The result as the first view saw it.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct EndRec {
    pub st: String,
    pub res: String,
    pub v: u32,
    pub epoch: u32,
    pub recv_ms: u64,
    pub plies: u32,
    /// UCI moves separated by spaces, as that view had them.
    pub moves: String,
    /// The view learned of the end from a `full`, not an `end` frame.
    pub via_full: bool,
    /// The view learned of the end from an archived result (`end` with `arch`): it carries no
    /// moves, so they are not compared.
    #[serde(default)]
    pub arch: bool,
}

#[derive(Clone, Debug, Default)]
struct View {
    last_v: Option<u32>,
    plies: u32,
    clock: Option<Clocks>,
    ended: bool,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct GameRec {
    pub id: String,
    pub white: Option<u64>,
    pub black: Option<u64>,
    pub init_cs: Option<u32>,
    pub inc_cs: Option<u32>,
    pub rated: Option<bool>,
    pub created_ms: u64,
    pub sent: Vec<Sent>,
    pub actions: Vec<Action>,
    pub acks: Vec<Ack>,
    pub end: Option<EndRec>,
    #[serde(skip)]
    views: BTreeMap<u64, View>,
    /// Players whose connection dropped while the game was live: the record is kept until each
    /// sees the game again (a `full`) or learns it is gone, so a late `full` does not open a
    /// second record for the same id.
    #[serde(skip)]
    awaiting: BTreeSet<u64>,
}

impl GameRec {
    fn new(id: &str, now_ms: u64) -> Self {
        Self {
            id: id.to_owned(),
            created_ms: now_ms,
            ..Self::default()
        }
    }

    /// The side `user` plays, from what the ledger knows.
    pub fn side_of(&self, user: u64) -> Option<Side> {
        if self.white == Some(user) {
            Some(Side::White)
        } else if self.black == Some(user) {
            Some(Side::Black)
        } else {
            None
        }
    }

    /// The first `plies` moves as the views of `epoch` announced them (`?` for a missing one).
    pub fn moves_at(&self, epoch: u32, plies: u32) -> String {
        let mut moves = vec!["?"; plies as usize];
        for ack in self.acks.iter().filter(|a| a.epoch == epoch) {
            if let Some(slot) = moves.get_mut(ack.ply as usize) {
                *slot = ack.uci.as_str();
            }
        }
        moves.join(" ")
    }

    fn ack(&mut self, ack: Ack, user: u64, out: &mut Vec<Violation>) {
        let in_slot = |a: &Ack| a.epoch == ack.epoch && a.ply == ack.ply;
        if let Some(have) = self.acks.iter().rev().find(|a| in_slot(a))
            && have.uci != ack.uci
        {
            out.push(
                Violation::new(
                    'b',
                    "ack-conflict",
                    Some(&self.id),
                    format!(
                        "ply {} was announced as {} and as {} within one server run",
                        ack.ply, have.uci, ack.uci
                    ),
                )
                .user(user),
            );
            return;
        }
        // A frame whose clock differs from the stored one is kept apart: after a recovery the
        // bot resends a move the dead server acked but never journaled, and the replayed move
        // is archived with its own clock, which the pre-death frame must not hide.
        let same = self
            .acks
            .iter_mut()
            .rev()
            .find(|a| in_slot(a) && (a.clk.is_none() || ack.clk.is_none() || a.clk == ack.clk));
        match same {
            Some(have) => {
                have.first_ms = have.first_ms.min(ack.first_ms);
                if have.clk.is_none() {
                    have.clk = ack.clk;
                }
            }
            None => self.acks.push(ack),
        }
    }

    fn set_end(&mut self, end: EndRec, user: u64, out: &mut Vec<Violation>) {
        match &self.end {
            None => self.end = Some(end),
            Some(first) => {
                // An archived result has no moves to compare.
                let moves_differ = !first.arch && !end.arch && first.moves != end.moves;
                if first.st != end.st || first.res != end.res || moves_differ {
                    out.push(
                        Violation::new(
                            'c',
                            "views-disagree",
                            Some(&self.id),
                            format!(
                                "one view saw {} {} after [{}], another {} {} after [{}]",
                                first.st, first.res, first.moves, end.st, end.res, end.moves
                            ),
                        )
                        .user(user),
                    );
                }
            }
        }
    }
}

/// Tags every ack and result of `recs` with the server incarnation it was read in, from the
/// time alone: the number of `kills` (in time order) whose [`Kill::bound_ms`] is at or before
/// the moment it was read. A run
/// that did not stop the server itself (`--defer-verify` with a stop from outside) records
/// everything as incarnation 0; this gives the verifier what the crash scenario knows by
/// construction.
pub fn assign_epochs(recs: &mut [GameRec], kills: &[Kill]) {
    let epoch_at = |ms: u64| kills.iter().filter(|kill| kill.bound_ms() <= ms).count() as u32;
    for rec in recs {
        for ack in &mut rec.acks {
            ack.epoch = epoch_at(ack.first_ms);
        }
        if let Some(end) = rec.end.as_mut() {
            end.epoch = epoch_at(end.recv_ms);
        }
    }
}

/// Where and when a frame was read.
#[derive(Clone, Copy, Debug)]
pub struct Rx {
    pub user: u64,
    pub epoch: u32,
    pub now_ms: u64,
}

#[derive(Default)]
pub struct Ledger {
    games: BTreeMap<String, GameRec>,
    /// Every time the server was stopped under the run, in order; `Ack::epoch` indexes it.
    pub kills: Vec<Kill>,
    /// Unexpected socket closes and open-socket samples: they date the real death of a server
    /// stopped from outside.
    pub close_log: CloseLog,
    violations: Vec<Violation>,
    violation_total: u64,
    created: u64,
}

impl Ledger {
    pub fn new() -> Self {
        Self::default()
    }

    fn rec(&mut self, id: &str, now_ms: u64) -> &mut GameRec {
        let created = &mut self.created;
        self.games.entry(id.to_owned()).or_insert_with(|| {
            *created += 1;
            GameRec::new(id, now_ms)
        })
    }

    fn record(&mut self, found: Vec<Violation>) {
        self.violation_total += found.len() as u64;
        for violation in found {
            if self.violations.len() < KEEP_VIOLATIONS {
                self.violations.push(violation);
            }
        }
    }

    /// A game was created for `rx.user` (a `start` frame, or `hello.g`).
    pub fn start(&mut self, rx: Rx, game: &str, side: Side) {
        let rec = self.rec(game, rx.now_ms);
        let slot = match side {
            Side::White => &mut rec.white,
            Side::Black => &mut rec.black,
        };
        *slot = Some(rx.user);
    }

    /// The bot sent a move.
    pub fn sent_move(&mut self, rx: Rx, game: &str, side: Side, ply: u32, uci: &str) {
        self.rec(game, rx.now_ms).sent.push(Sent {
            side,
            ply,
            uci: uci.to_owned(),
            at_ms: rx.now_ms,
        });
    }

    /// The bot sent `resign`, `abort`, `draw-offer` or `draw-accept`.
    pub fn sent_action(&mut self, rx: Rx, game: &str, side: Side, kind: &str) {
        self.rec(game, rx.now_ms).actions.push(Action {
            side,
            kind: kind.to_owned(),
            at_ms: rx.now_ms,
        });
    }

    /// The connection of `rx.user` is gone: its views of live games start over at the next
    /// `full`, and the games it plays wait for that `full` (or a `gone`) before settling.
    pub fn connection_lost(&mut self, user: u64) {
        for rec in self.games.values_mut().filter(|r| r.end.is_none()) {
            rec.views.remove(&user);
            if rec.side_of(user).is_some() {
                rec.awaiting.insert(user);
            }
        }
    }

    /// The server answered `gone` to `user` for `game`: no `full` will follow.
    pub fn view_gone(&mut self, user: u64, game: &str) {
        if let Some(rec) = self.games.get_mut(game) {
            rec.awaiting.remove(&user);
        }
    }

    /// A socket ended at `now_ms` without the bot closing or dropping it.
    pub fn connection_closed(&mut self, now_ms: u64) {
        if self.close_log.closes.len() < MAX_LOG {
            self.close_log.closes.push(now_ms);
        }
    }

    /// `open` sockets were up at `now_ms`.
    pub fn sample_open(&mut self, now_ms: u64, open: u64) {
        if self.close_log.open.len() < MAX_LOG {
            self.close_log.open.push([now_ms, open]);
        }
    }

    /// A violation found outside the ledger (the bot's own mirror disagreeing with a frame).
    pub fn report(&mut self, violation: Violation) {
        self.record(vec![violation]);
    }

    pub fn mark_kill(&mut self, ms: u64, graceful: bool) {
        self.kills.push(Kill::at(ms, graceful));
    }

    /// Records one frame read by `rx.user` and checks it against that view.
    pub fn frame(&mut self, rx: Rx, frame: &Frame) {
        let mut found = Vec::new();
        match frame {
            Frame::Full(full) => self.on_full(rx, full, &mut found),
            Frame::Move(m) => self.on_move(rx, m, &mut found),
            Frame::End(e) => self.on_end(rx, e, &mut found),
            Frame::Offer(o) => {
                if let Some(rec) = self.games.get_mut(&o.g) {
                    check_event(rec, rx.user, o.v, "offer", &mut found);
                }
            }
            Frame::Clock(c) => {
                if let Some(view) = self
                    .games
                    .get_mut(&c.g)
                    .and_then(|rec| rec.views.get_mut(&rx.user))
                {
                    view.clock = Some(c.c);
                }
            }
            _ => {}
        }
        self.record(found);
    }

    fn on_full(&mut self, rx: Rx, full: &Full, found: &mut Vec<Violation>) {
        let rec = self.rec(&full.g, rx.now_ms);
        rec.white = rec.white.or_else(|| user_of_name(&full.w.u));
        rec.black = rec.black.or_else(|| user_of_name(&full.b.u));
        rec.init_cs = Some(full.c.init);
        rec.inc_cs = Some(full.c.inc);
        rec.rated = Some(full.rated);
        rec.awaiting.remove(&rx.user);
        let moves: Vec<&str> = full.moves.split_whitespace().collect();
        let ended = is_end_status(&full.st);
        let clock = Clocks {
            w: full.c.w,
            b: full.c.b,
        };
        if clock.w < 0 || clock.b < 0 {
            found.push(
                Violation::new(
                    'd',
                    "clock-negative",
                    Some(&full.g),
                    format!("full carries clocks {} / {}", clock.w, clock.b),
                )
                .user(rx.user),
            );
        }
        rec.views.insert(
            rx.user,
            View {
                last_v: Some(full.v),
                plies: moves.len() as u32,
                clock: Some(clock),
                ended,
            },
        );
        for (ply, uci) in moves.iter().enumerate() {
            rec.ack(
                Ack {
                    epoch: rx.epoch,
                    ply: ply as u32,
                    uci: (*uci).to_owned(),
                    v: full.v,
                    first_ms: rx.now_ms,
                    clk: None,
                },
                rx.user,
                found,
            );
        }
        if ended {
            let end = EndRec {
                st: full.st.clone(),
                res: full.res.clone().unwrap_or_else(|| "*".to_owned()),
                v: full.v,
                epoch: rx.epoch,
                recv_ms: rx.now_ms,
                plies: moves.len() as u32,
                moves: full.moves.clone(),
                via_full: true,
                arch: false,
            };
            rec.set_end(end, rx.user, found);
        }
    }

    fn on_move(&mut self, rx: Rx, m: &MoveFrame, found: &mut Vec<Violation>) {
        let Some(rec) = self.games.get_mut(&m.g) else {
            return;
        };
        if !check_event(rec, rx.user, m.v, "move", found) {
            return;
        }
        let inc = i64::from(rec.inc_cs.unwrap_or(0));
        let id = rec.id.clone();
        let Some(view) = rec.views.get_mut(&rx.user) else {
            return;
        };
        let ply = view.plies;
        let mover = Side::of_ply(ply as usize);
        view.plies += 1;
        let prev = view.clock.replace(m.c);
        if m.c.w < 0 || m.c.b < 0 {
            found.push(
                Violation::new(
                    'd',
                    "clock-negative",
                    Some(&id),
                    format!("move {ply} carries clocks {} / {}", m.c.w, m.c.b),
                )
                .user(rx.user),
            );
        }
        if let Some(prev) = prev {
            if m.c.get(mover) > prev.get(mover) + inc {
                found.push(
                    Violation::new(
                        'd',
                        "clock-increase",
                        Some(&id),
                        format!(
                            "move {ply}: {mover:?}'s clock went {} -> {} with an increment of {inc}",
                            prev.get(mover),
                            m.c.get(mover)
                        ),
                    )
                    .user(rx.user),
                );
            }
            if m.c.get(mover.other()) != prev.get(mover.other()) {
                found.push(
                    Violation::new(
                        'd',
                        "opponent-clock-changed",
                        Some(&id),
                        format!(
                            "move {ply}: {:?}'s clock went {} -> {} on the other side's move",
                            mover.other(),
                            prev.get(mover.other()),
                            m.c.get(mover.other())
                        ),
                    )
                    .user(rx.user),
                );
            }
        }
        rec.ack(
            Ack {
                epoch: rx.epoch,
                ply,
                uci: m.u.clone(),
                v: m.v,
                first_ms: rx.now_ms,
                clk: Some(m.c),
            },
            rx.user,
            found,
        );
    }

    /// An `end` with `arch`: the answer to a `sub` for a game that left memory. It is final and
    /// its `v` is not an event count, so there is no gap check, and the socket had no seat.
    fn on_arch_end(&mut self, rx: Rx, e: &EndFrame, found: &mut Vec<Violation>) {
        let Some(rec) = self.games.get_mut(&e.g) else {
            return;
        };
        if let Some(view) = rec.views.get_mut(&rx.user) {
            view.ended = true;
        }
        let end = EndRec {
            st: e.st.clone(),
            res: e.res.clone(),
            v: e.v,
            epoch: rx.epoch,
            recv_ms: rx.now_ms,
            plies: e.v.saturating_sub(1),
            moves: String::new(),
            via_full: false,
            arch: true,
        };
        rec.set_end(end, rx.user, found);
    }

    fn on_end(&mut self, rx: Rx, e: &EndFrame, found: &mut Vec<Violation>) {
        if e.arch {
            return self.on_arch_end(rx, e, found);
        }
        let Some(rec) = self.games.get_mut(&e.g) else {
            return;
        };
        if !check_event(rec, rx.user, e.v, "end", found) {
            return;
        }
        if e.c.w < 0 || e.c.b < 0 {
            found.push(
                Violation::new(
                    'd',
                    "clock-negative",
                    Some(&e.g),
                    format!("end carries clocks {} / {}", e.c.w, e.c.b),
                )
                .user(rx.user),
            );
        }
        let Some(view) = rec.views.get_mut(&rx.user) else {
            return;
        };
        view.ended = true;
        let plies = view.plies;
        let end = EndRec {
            st: e.st.clone(),
            res: e.res.clone(),
            v: e.v,
            epoch: rx.epoch,
            recv_ms: rx.now_ms,
            plies,
            moves: rec.moves_at(rx.epoch, plies),
            via_full: false,
            arch: false,
        };
        rec.set_end(end, rx.user, found);
    }

    /// Games whose result was seen and whose views are all finished with no dropped player still
    /// to reconnect (or silent for `stale_ms`), at least `grace_ms` after the result: the grace
    /// is the window in which a second `end` or a frame after it would still be caught.
    pub fn take_settled(&mut self, now_ms: u64, grace_ms: u64, stale_ms: u64) -> Vec<GameRec> {
        let ready: Vec<String> = self
            .games
            .values()
            .filter(|rec| {
                rec.end.as_ref().is_some_and(|end| {
                    let age = now_ms.saturating_sub(end.recv_ms);
                    age >= grace_ms
                        && ((rec.awaiting.is_empty() && rec.views.values().all(|v| v.ended))
                            || age >= stale_ms)
                })
            })
            .map(|rec| rec.id.clone())
            .collect();
        ready
            .into_iter()
            .filter_map(|id| self.games.remove(&id))
            .collect()
    }

    /// Every game still in the ledger (the end of a run).
    pub fn drain(&mut self) -> Vec<GameRec> {
        std::mem::take(&mut self.games).into_values().collect()
    }

    /// Ids of games that are running as far as the ledger knows, at most `limit`.
    pub fn live_ids(&self, limit: usize) -> Vec<String> {
        self.games
            .values()
            .filter(|r| r.end.is_none())
            .take(limit)
            .map(|r| r.id.clone())
            .collect()
    }

    /// Games not yet settled.
    pub fn open_games(&self) -> usize {
        self.games.len()
    }

    /// Games ever recorded.
    pub fn created(&self) -> u64 {
        self.created
    }

    /// The online violations kept so far and how many there were in all.
    pub fn violations(&self) -> (&[Violation], u64) {
        (&self.violations, self.violation_total)
    }
}

/// The checks every `v`-carrying frame shares. Returns false when the frame must be ignored
/// (no view of this game).
fn check_event(
    rec: &mut GameRec,
    user: u64,
    v: u32,
    what: &str,
    found: &mut Vec<Violation>,
) -> bool {
    let id = rec.id.clone();
    let Some(view) = rec.views.get_mut(&user) else {
        return false;
    };
    if view.ended {
        found.push(
            Violation::new(
                'c',
                "frame-after-end",
                Some(&id),
                format!("a {what} (v {v}) arrived after the end"),
            )
            .user(user),
        );
        return false;
    }
    if let Some(last) = view.last_v {
        if v <= last {
            found.push(
                Violation::new(
                    'c',
                    "v-not-increasing",
                    Some(&id),
                    format!("{what} with v {v} after v {last}"),
                )
                .user(user),
            );
        } else if v > last + 1 {
            found.push(
                Violation::new(
                    'c',
                    "v-gap",
                    Some(&id),
                    format!("{what} with v {v} after v {last}: a frame was skipped"),
                )
                .user(user),
            );
        }
    }
    view.last_v = Some(v);
    true
}

/// Per-game summary of the ledger for the report.
pub fn count_by_status(recs: &[GameRec]) -> HashMap<String, u64> {
    let mut counts = HashMap::new();
    for rec in recs {
        let st = rec.end.as_ref().map_or("unfinished", |e| e.st.as_str());
        *counts.entry(st.to_owned()).or_insert(0) += 1;
    }
    counts
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_archived_end_is_not_checked_against_the_event_sequence() {
        let rx = Rx {
            user: 1,
            epoch: 0,
            now_ms: 10,
        };
        let mut ledger = Ledger::new();
        ledger.start(rx, "0000000a", Side::White);
        let full: Frame = serde_json::from_str(
            r#"{"t":"full","d":{"g":"0000000a","v":30,"rated":true,"w":{"u":"p1","r":1500,"on":true},"b":{"u":"p2","r":1500,"on":true},"moves":"","c":{"w":100,"b":100,"init":100,"inc":0,"run":null,"ts":1},"st":"started","res":"*","off":null,"spec":0}}"#,
        )
        .unwrap();
        ledger.frame(rx, &full);
        // The archived end counts plies plus one: lower than a `v` the view already saw.
        let end: Frame = serde_json::from_str(
            r#"{"t":"end","d":{"g":"0000000a","v":26,"st":"resign","res":"1-0","c":{"w":5,"b":6},"arch":true}}"#,
        )
        .unwrap();
        ledger.frame(rx, &end);
        ledger.frame(rx, &end);
        assert_eq!(ledger.violations().1, 0, "{:?}", ledger.violations().0);
        let rec = ledger.drain().pop().unwrap();
        let end = rec.end.unwrap();
        assert!(end.arch && end.v == 26 && end.st == "resign");
    }

    fn reconnect_storm(id: &str, t: u64) -> Ledger {
        let rx = |user, now_ms| Rx {
            user,
            epoch: 0,
            now_ms,
        };
        let full: Frame = serde_json::from_str(&format!(
            r#"{{"t":"full","d":{{"g":"{id}","v":15,"rated":true,"w":{{"u":"p1","r":1500,"on":true}},"b":{{"u":"p2","r":1500,"on":true}},"moves":"","c":{{"w":100,"b":100,"init":100,"inc":0,"run":null,"ts":1}},"st":"started","res":"*","off":null,"spec":0}}}}"#
        ))
        .unwrap();
        let end: Frame = serde_json::from_str(&format!(
            r#"{{"t":"end","d":{{"g":"{id}","v":16,"st":"resign","res":"1-0","c":{{"w":100,"b":100}}}}}}"#
        ))
        .unwrap();
        let mut ledger = Ledger::new();
        ledger.start(rx(1, 10), id, Side::White);
        ledger.start(rx(2, 10), id, Side::Black);
        ledger.frame(rx(1, 20), &full);
        ledger.frame(rx(2, 20), &full);
        ledger.connection_lost(1);
        ledger.frame(rx(2, t), &end);
        assert!(ledger.take_settled(t + 3_500, 3_000, 120_000).is_empty());
        ledger
    }

    #[test]
    fn a_dropped_player_reconnecting_after_the_grace_joins_the_same_record() {
        let (id, t) = ("0000000b", 1_000);
        let mut ledger = reconnect_storm(id, t);
        let last: Frame = serde_json::from_str(&format!(
            r#"{{"t":"full","d":{{"g":"{id}","v":16,"rated":true,"w":{{"u":"p1","r":1500,"on":true}},"b":{{"u":"p2","r":1500,"on":true}},"moves":"","c":{{"w":100,"b":100,"init":100,"inc":0,"run":null,"ts":1}},"st":"resign","res":"1-0","off":null,"spec":0}}}}"#
        ))
        .unwrap();
        let rx = Rx {
            user: 1,
            epoch: 0,
            now_ms: t + 5_600,
        };
        ledger.frame(rx, &last);
        let settled = ledger.take_settled(t + 9_000, 3_000, 120_000);
        assert_eq!(settled.len(), 1);
        assert_eq!(ledger.created(), 1);
        assert_eq!(ledger.violations().1, 0, "{:?}", ledger.violations().0);
        let rec = &settled[0];
        let view = &rec.views[&1];
        assert!(view.ended && view.last_v == Some(16));
        let end = rec.end.as_ref().unwrap();
        assert!(end.st == "resign" && end.res == "1-0" && end.recv_ms == t);
    }

    #[test]
    fn a_dropped_player_told_the_game_is_gone_lets_it_settle() {
        let (id, t) = ("0000000c", 1_000);
        let mut ledger = reconnect_storm(id, t);
        ledger.view_gone(1, id);
        let settled = ledger.take_settled(t + 3_500, 3_000, 120_000);
        assert_eq!(settled.len(), 1);
        assert_eq!(ledger.created(), 1);
    }

    #[test]
    fn epochs_follow_the_kills_by_time() {
        let ack = |first_ms| Ack {
            epoch: 0,
            ply: 0,
            uci: "e2e4".to_owned(),
            v: 1,
            first_ms,
            clk: None,
        };
        let mut rec = GameRec::new("g", 0);
        rec.acks = vec![ack(999), ack(1_000), ack(2_500)];
        rec.end = Some(EndRec {
            st: "resign".to_owned(),
            res: "1-0".to_owned(),
            v: 2,
            epoch: 0,
            recv_ms: 3_000,
            plies: 1,
            moves: "e2e4".to_owned(),
            via_full: false,
            arch: false,
        });
        let kills = [Kill::at(1_000, false), Kill::at(2_000, true)];
        let mut recs = [rec];
        assign_epochs(&mut recs, &kills);
        let epochs: Vec<u32> = recs[0].acks.iter().map(|a| a.epoch).collect();
        assert_eq!(epochs, [0, 1, 2]);
        assert_eq!(recs[0].end.as_ref().unwrap().epoch, 2);
        assign_epochs(&mut recs, &[]);
        assert!(recs[0].acks.iter().all(|a| a.epoch == 0));
    }

    #[test]
    fn epochs_follow_the_observed_death_not_the_signal() {
        let ack = |first_ms| Ack {
            epoch: 0,
            ply: 0,
            uci: "e2e4".to_owned(),
            v: 1,
            first_ms,
            clk: None,
        };
        let mut rec = GameRec::new("g", 0);
        rec.acks = vec![ack(1_500), ack(2_700), ack(2_701)];
        let kills = [Kill {
            death_ms: Some(2_700),
            ..Kill::at(1_000, false)
        }];
        assign_epochs(std::slice::from_mut(&mut rec), &kills);
        let epochs: Vec<u32> = rec.acks.iter().map(|a| a.epoch).collect();
        assert_eq!(epochs, [0, 1, 1]);
    }

    #[test]
    fn the_death_is_the_first_burst_of_unexpected_closes() {
        let mut log = CloseLog {
            closes: (0..10).map(|i| 1_100 + i * 200).collect(),
            open: vec![[900, 4_000], [1_500, 4_000]],
        };
        // Ten scattered closes are not a death.
        assert_eq!(log.death_after(1_000), None);
        // 3,000 closes within 40 ms are (5 % of 4,000 is 200).
        log.closes.extend((0..3_000).map(|i| 3_700 + i / 75));
        assert_eq!(log.death_after(1_000), Some(3_700));
        // A burst before the kill was sent does not count.
        assert_eq!(log.death_after(3_701), Some(3_701));
        assert_eq!(log.death_after(3_739), None);
        // 150 closes in the window are fewer than 5 % of 4,000.
        let few = CloseLog {
            closes: vec![5_000; 150],
            open: vec![[900, 4_000]],
        };
        assert_eq!(few.death_after(1_000), None);
        // A tiny run: all five of the sockets that were open.
        let tiny = CloseLog {
            closes: vec![7, 7, 8, 8, 9],
            open: vec![[0, 5]],
        };
        assert_eq!(tiny.death_after(1), Some(7));
        let mut ledger = Ledger::new();
        ledger.connection_lost(1);
        assert!(ledger.close_log.closes.is_empty());
        ledger.connection_closed(5);
        ledger.sample_open(6, 2);
        assert_eq!(ledger.close_log.closes, [5]);
        assert_eq!(ledger.close_log.open, [[6, 2]]);
    }

    #[test]
    fn a_replayed_move_with_another_clock_is_kept_apart() {
        let ack = |first_ms, clk: Option<i64>| Ack {
            epoch: 0,
            ply: 2,
            uci: "g2g4".to_owned(),
            v: 3,
            first_ms,
            clk: clk.map(|w| Clocks { w, b: 100 }),
        };
        let mut rec = GameRec::new("g", 0);
        let mut out = Vec::new();
        rec.ack(ack(2_650, Some(2_349)), 1, &mut out);
        rec.ack(ack(2_651, Some(2_349)), 2, &mut out);
        rec.ack(ack(2_652, None), 2, &mut out);
        assert_eq!(rec.acks.len(), 1);
        rec.ack(ack(8_000, Some(2_347)), 1, &mut out);
        assert_eq!(rec.acks.len(), 2);
        assert_eq!(rec.acks[1].clk.map(|c| c.w), Some(2_347));
        rec.ack(ack(8_001, Some(2_347)), 2, &mut out);
        assert_eq!(rec.acks.len(), 2);
        assert!(out.is_empty());
    }
}
