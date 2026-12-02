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

use std::collections::{BTreeMap, HashMap};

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
        let existing = self
            .acks
            .iter_mut()
            .rev()
            .find(|a| a.epoch == ack.epoch && a.ply == ack.ply);
        match existing {
            Some(have) if have.uci != ack.uci => out.push(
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
            ),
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
                if first.st != end.st || first.res != end.res || first.moves != end.moves {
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
/// time alone: the number of `kills` (in time order) at or before the moment it was read. A run
/// that did not stop the server itself (`--defer-verify` with a stop from outside) records
/// everything as incarnation 0; this gives the verifier what the crash scenario knows by
/// construction.
pub fn assign_epochs(recs: &mut [GameRec], kills: &[Kill]) {
    let epoch_at = |ms: u64| kills.iter().filter(|kill| kill.ms <= ms).count() as u32;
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
    /// `full`.
    pub fn connection_lost(&mut self, user: u64) {
        for rec in self.games.values_mut().filter(|r| r.end.is_none()) {
            rec.views.remove(&user);
        }
    }

    /// A violation found outside the ledger (the bot's own mirror disagreeing with a frame).
    pub fn report(&mut self, violation: Violation) {
        self.record(vec![violation]);
    }

    pub fn mark_kill(&mut self, ms: u64, graceful: bool) {
        self.kills.push(Kill { ms, graceful });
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

    fn on_end(&mut self, rx: Rx, e: &EndFrame, found: &mut Vec<Violation>) {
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
        };
        rec.set_end(end, rx.user, found);
    }

    /// Games whose result was seen and whose views are all finished (or silent for `stale_ms`),
    /// at least `grace_ms` after the result: the grace is the window in which a second `end` or
    /// a frame after it would still be caught.
    pub fn take_settled(&mut self, now_ms: u64, grace_ms: u64, stale_ms: u64) -> Vec<GameRec> {
        let ready: Vec<String> = self
            .games
            .values()
            .filter(|rec| {
                rec.end.as_ref().is_some_and(|end| {
                    let age = now_ms.saturating_sub(end.recv_ms);
                    age >= grace_ms && (rec.views.values().all(|v| v.ended) || age >= stale_ms)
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
        });
        let kills = [
            Kill {
                ms: 1_000,
                graceful: false,
            },
            Kill {
                ms: 2_000,
                graceful: true,
            },
        ];
        let mut recs = [rec];
        assign_epochs(&mut recs, &kills);
        let epochs: Vec<u32> = recs[0].acks.iter().map(|a| a.epoch).collect();
        assert_eq!(epochs, [0, 1, 2]);
        assert_eq!(recs[0].end.as_ref().unwrap().epoch, 2);
        assign_epochs(&mut recs, &[]);
        assert!(recs[0].acks.iter().all(|a| a.epoch == 0));
    }
}
