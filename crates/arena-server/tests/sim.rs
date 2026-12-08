//! Deterministic simulation of one shard: scripted bots with log-normal think times, random
//! disconnects (closed sockets and presence flickers), reordered and duplicated messages,
//! spectators, a crash at a random instant that keeps only the committed journal prefix, a
//! rebuild of every live game through `Input::Recover`, and play on afterwards.
//!
//! Everything is seeded: a failing seed reproduces exactly (`SIM_SEED=n cargo test --test sim
//! one_seed -- --nocapture`). The default run covers 200 seeds; `SIM_SEEDS=n` overrides it and
//! the ignored `long_run` covers 3000.
//!
//! Invariants checked (panics name the seed):
//! - `v` of broadcast events is exactly `previous + 1` per game; every `full` carries the
//!   current `v` (the first one after a restart sets the new baseline).
//! - at most one `end` frame, one `Ended` effect and one `End` record per game and run; at most
//!   one durable `End` per game overall.
//! - no clock value in any frame or live clock is negative.
//! - no frame is addressed to a socket after the shard processed its `ConnGone`.
//! - a `start` frame is released only after the game's `Create` record is committed, and
//!   `Notice::EndDurable` (which opens a rematch) only after the game's `End` is committed, once.
//! - every journaled `Move` matches the live game at that instant (ply, move, stored clock).
//! - stale handles reach nothing: exactly one `err gone` to the sender, no journal record, no
//!   change of any game.
//! - after the crash, every game whose `Create` is committed and `End` is not is recovered with
//!   exactly the committed prefix of the live game's moves (so every acked move that was
//!   committed is present), the same position, and each side's clock equal to its stored value
//!   after its last journaled move; it is paused until the side to move returns or 30 s pass.
//! - every recovery of a running game journals a `Snapshot` of it (its only durable copy was in
//!   the tables read at start), and a game recovered during a rotation pass, in a slot the pass
//!   already left behind, survives the rotation and a second crash
//!   (`recovered_games_survive_a_rotation_and_a_second_crash`, with and without the driver
//!   announcing its recoveries).

use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::{Arc, Mutex};

use arena_core::clock::ClockConfig;
use arena_core::codec::{CreateRec, JournalRec, MoveRec, SnapshotRec, Status as CStatus};
use arena_core::game::{self, Cmd, Color, Game};
use arena_core::ids::{GameId, GameIdGen};
use arena_server::config::LobbySection;
use arena_server::lobby::{
    Cx, LiveSet, Lobby, LobbyMsg, LobbyStats, Origin, Out, Party, Rated, Who, notice_handler,
};
use arena_server::shard::{
    Action, ConnRef, CreateGame, Effects, GameHandle, Input, MoveIn, MoveSpec, Notice, PlayerInit,
    RecoverIn, ShardConfig, ShardCore, UciBuf,
};
use arena_server::wire::ErrCode;
use serde_json::Value;

struct Rng(u64);

impl Rng {
    fn new(seed: u64) -> Self {
        Rng(seed.wrapping_mul(0x9E37_79B9_7F4A_7C15) ^ 0xD1B5_4A32_D192_ED03)
    }

    fn next(&mut self) -> u64 {
        self.0 = self.0.wrapping_add(0x9E37_79B9_7F4A_7C15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
        z ^ (z >> 31)
    }

    fn below(&mut self, n: u64) -> u64 {
        self.next() % n.max(1)
    }

    fn range(&mut self, lo: u64, hi: u64) -> u64 {
        lo + self.below(hi - lo + 1)
    }

    /// `true` with probability `permille / 1000`.
    fn chance(&mut self, permille: u64) -> bool {
        self.below(1000) < permille
    }

    fn unit(&mut self) -> f64 {
        (self.next() >> 11) as f64 / (1u64 << 53) as f64
    }

    fn normal(&mut self) -> f64 {
        let (u, v) = (self.unit().max(1e-12), self.unit());
        (-2.0 * u.ln()).sqrt() * (2.0 * std::f64::consts::PI * v).cos()
    }

    fn lognormal_cs(&mut self, median_cs: f64, sigma: f64) -> u64 {
        ((median_cs * (sigma * self.normal()).exp()) as u64).clamp(1, 20_000)
    }
}

#[derive(Clone, Debug)]
enum Ev {
    Create(usize),
    Think {
        game: usize,
        side: usize,
        epoch: u64,
    },
    Disconnect {
        game: usize,
        side: usize,
    },
    Reconnect {
        game: usize,
        side: usize,
        epoch: u64,
    },
    SpecJoin(usize),
    SpecLeave(usize),
    /// A client sends `input` on `conn` (dropped when the socket is already closed).
    Send(ConnRef, Input),
    /// The socket's close is reported to the shard, after everything it sent.
    SendClose(ConnRef),
    /// An input arrives at the shard.
    Deliver(Input),
    Tick,
    Commit,
    SnapshotTick,
    Probe,
    Crash,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Owner {
    Player(usize, usize),
    Spectator(usize),
}

struct Bot {
    user: u64,
    conn: Option<ConnRef>,
    /// The socket is alive but the shard was told it is gone (a presence flicker).
    away: bool,
    handle: Option<GameHandle>,
    mirror: Game,
    v: u32,
    over: bool,
    scheduled: bool,
    epoch: u64,
    opp_offer: bool,
    slow: bool,
    /// Gave up after the restart: never reconnects.
    absent: bool,
}

struct SimGame {
    /// Both bots shuffle a knight, so the game repeats positions.
    shuffle: bool,
    id: u64,
    initial_cs: u32,
    inc_cs: u32,
    bots: [Bot; 2],
    specs: Vec<ConnRef>,
}

struct GatedFrame {
    mark: usize,
    to: Vec<ConnRef>,
    value: Value,
}

struct Sim {
    seed: u64,
    rng: Rng,
    now: u64,
    seq: u64,
    queue: BTreeMap<(u64, u64), Ev>,
    core: ShardCore,
    fx: Effects,
    /// Index into `journal` of the core's journal sequence zero.
    base: usize,
    journal: Vec<JournalRec>,
    committed: usize,
    gated: Vec<GatedFrame>,
    /// `EndDurable` notices waiting for their `End` record: journal index and game id.
    gated_notices: Vec<(usize, u64)>,
    end_durable_seen: HashSet<u64>,
    ticks: HashSet<u64>,
    games: Vec<SimGame>,
    by_id: HashMap<u64, usize>,
    handles: HashMap<u64, GameHandle>,
    conn_owner: HashMap<ConnRef, Owner>,
    dead: HashSet<ConnRef>,
    shard_gone: HashSet<ConnRef>,
    conn_last: HashMap<ConnRef, u64>,
    conn_gen: HashMap<u32, u32>,
    free_idx: Vec<u32>,
    next_idx: u32,
    last_v: HashMap<u64, u32>,
    end_frames: HashMap<u64, u32>,
    ended_fx: HashMap<u64, u32>,
    end_records: HashMap<u64, u32>,
    evicted: Vec<(u64, GameHandle)>,
    acked: Vec<(u64, u32, u16)>,
    frames_seen: u64,
    /// Stored clock of each side after its last journaled move (the shadow of the live clock).
    shadow: HashMap<(u64, usize), u32>,
    /// The previous snapshot pass wrapped (the next tick begins a new one).
    snap_wrapped: bool,
    /// Effects of the recovery steps, folded into the world after the restart.
    recover_fx: Vec<Effects>,
    crashed: bool,
    crash_report: Option<CrashReport>,
    stats: BTreeMap<String, u64>,
}

#[derive(Default, Clone, Copy, Debug)]
struct CrashReport {
    live_at_crash: usize,
    recovered: usize,
    acked_committed_checked: usize,
}

const SLOW_MEDIAN_DIV: f64 = 14.0;
const FAST_MEDIAN_DIV: f64 = 70.0;
const MAX_PLY_BEFORE_RESIGN: u32 = 140;

impl Sim {
    fn new(seed: u64, games: usize, crash: bool) -> Self {
        let mut rng = Rng::new(seed);
        let controls: [(u32, u32); 5] = [
            (1_000, 0),
            (3_000, 0),
            (6_000, 100),
            (6_000, 0),
            (18_000, 200),
        ];
        let mut sim_games = Vec::new();
        for gi in 0..games {
            let (initial_cs, inc_cs) = controls[rng.below(controls.len() as u64) as usize];
            let slow = rng.chance(300);
            let bot = |user: u64, slow: bool| Bot {
                user,
                conn: None,
                away: false,
                handle: None,
                mirror: Game::new(),
                v: 0,
                over: false,
                scheduled: false,
                epoch: 0,
                opp_offer: false,
                slow,
                absent: false,
            };
            sim_games.push(SimGame {
                shuffle: rng.chance(120),
                id: 1_000 + gi as u64,
                initial_cs,
                inc_cs,
                bots: [
                    bot(10 * gi as u64 + 1, slow),
                    bot(10 * gi as u64 + 2, rng.chance(300)),
                ],
                specs: Vec::new(),
            });
        }
        let by_id = sim_games
            .iter()
            .enumerate()
            .map(|(i, g)| (g.id, i))
            .collect();
        let mut sim = Sim {
            seed,
            rng,
            now: 0,
            seq: 0,
            queue: BTreeMap::new(),
            core: ShardCore::new(ShardConfig::default()),
            fx: Effects::default(),
            base: 0,
            journal: Vec::new(),
            committed: 0,
            gated: Vec::new(),
            gated_notices: Vec::new(),
            end_durable_seen: HashSet::new(),
            ticks: HashSet::new(),
            games: sim_games,
            by_id,
            handles: HashMap::new(),
            conn_owner: HashMap::new(),
            dead: HashSet::new(),
            shard_gone: HashSet::new(),
            conn_last: HashMap::new(),
            conn_gen: HashMap::new(),
            free_idx: Vec::new(),
            next_idx: 1,
            last_v: HashMap::new(),
            end_frames: HashMap::new(),
            ended_fx: HashMap::new(),
            end_records: HashMap::new(),
            evicted: Vec::new(),
            acked: Vec::new(),
            frames_seen: 0,
            shadow: HashMap::new(),
            snap_wrapped: true,
            recover_fx: Vec::new(),
            crashed: false,
            crash_report: None,
            stats: BTreeMap::new(),
        };
        for gi in 0..games {
            let at = sim.rng.range(0, 600);
            sim.at(at, Ev::Create(gi));
            for _ in 0..sim.rng.below(3) {
                let at = sim.rng.range(10, 4_000);
                sim.at(at, Ev::SpecJoin(gi));
            }
        }
        sim.at(1, Ev::Commit);
        sim.at(100, Ev::SnapshotTick);
        sim.at(500, Ev::Probe);
        if crash {
            let at = sim.rng.range(50, 9_000);
            sim.at(at, Ev::Crash);
        }
        sim
    }

    fn fail(&self, msg: &str) -> ! {
        panic!("seed {} at t={}: {msg}", self.seed, self.now);
    }

    fn check(&self, cond: bool, msg: &str) {
        if !cond {
            self.fail(msg);
        }
    }

    fn at(&mut self, t: u64, ev: Ev) {
        self.seq += 1;
        self.queue.insert((t.max(self.now), self.seq), ev);
    }

    fn new_conn(&mut self, owner: Owner) -> ConnRef {
        let idx = if !self.free_idx.is_empty() && self.rng.chance(600) {
            let at = self.rng.below(self.free_idx.len() as u64) as usize;
            self.free_idx.swap_remove(at)
        } else {
            self.next_idx += 1;
            self.next_idx
        };
        let generation = self.conn_gen.entry(idx).or_insert(0);
        *generation += 1;
        let conn = ConnRef {
            idx,
            generation: *generation,
        };
        self.conn_owner.insert(conn, owner);
        conn
    }

    fn player_init(&self, gi: usize, si: usize, conn: Option<ConnRef>) -> PlayerInit {
        PlayerInit {
            name: format!("p{}", self.games[gi].bots[si].user).into(),
            rating: 1500,
            conn,
        }
    }

    // ---- network ---------------------------------------------------------------------

    /// Client side: `input` leaves `conn` now and arrives after a random delay, in order per
    /// socket; across sockets messages overtake each other.
    fn send(&mut self, conn: ConnRef, input: Input) {
        if self.dead.contains(&conn) {
            return;
        }
        if let Some(&Owner::Player(g, s)) = self.conn_owner.get(&conn)
            && self.games[g].bots[s].away
        {
            return;
        }
        let delay = self.rng.range(0, 12);
        let last = self.conn_last.get(&conn).copied().unwrap_or(0);
        let arrive = (self.now + delay).max(last);
        self.conn_last.insert(conn, arrive);
        self.at(arrive, Ev::Deliver(input));
    }

    fn close_socket(&mut self, conn: ConnRef) {
        self.dead.insert(conn);
        let delay = self.rng.range(0, 12);
        let last = self.conn_last.get(&conn).copied().unwrap_or(0);
        let arrive = (self.now + delay).max(last);
        self.conn_last.insert(conn, arrive);
        self.at(arrive, Ev::SendClose(conn));
    }

    // ---- shard stepping and effects --------------------------------------------------

    fn step_shard(&mut self, input: Input) {
        let mut fx = std::mem::take(&mut self.fx);
        fx.clear();
        self.core.step_into(self.now, input, &mut fx);
        self.after_step(&fx);
        self.fx = fx;
    }

    fn after_step(&mut self, fx: &Effects) {
        for rec in &fx.journal {
            self.journal_record(rec);
        }
        for notice in &fx.notices {
            self.notice(notice);
        }
        for gated in &fx.gated_notices {
            let Notice::EndDurable { game_id, .. } = &gated.notice else {
                self.fail("only EndDurable is gated");
            };
            let index = self.base + usize::try_from(gated.mark).unwrap() - 1;
            self.check(
                matches!(self.journal.get(index), Some(JournalRec::End(e)) if e.game_id == *game_id),
                &format!("EndDurable of game {game_id} is gated on the wrong record"),
            );
            self.gated_notices
                .push((self.base + usize::try_from(gated.mark).unwrap(), *game_id));
        }
        if let Some(p) = fx.snapshot {
            self.check(p.failed.is_none(), "a snapshot pass failed");
            self.check(
                p.seq_mark <= self.core.journal_seq(),
                "snapshot mark is ahead of the journal",
            );
            self.snap_wrapped = p.wrapped;
        }
        for ended in &fx.ended {
            let id = ended.header.game_id;
            let n = self.ended_fx.entry(id).or_insert(0);
            *n += 1;
            let n = *n;
            self.check(n == 1, &format!("game {id} ended twice (Ended effect)"));
            self.check(
                ended.moves.len() == ended.clk_cs.len(),
                "Ended moves and clocks differ",
            );
        }
        let mut step_last: HashMap<u64, u32> = HashMap::new();
        for frame in &fx.frames {
            self.frames_seen += 1;
            let value: Value = serde_json::from_slice(&frame.bytes).expect("frame is json");
            self.check_frame(&value, &mut step_last);
            self.check_gate(frame.gate, &value);
            let to = fx.targets(frame.to).to_vec();
            if let Some(gate) = frame.gate {
                let mark = self.base + usize::try_from(gate).unwrap();
                self.gated.push(GatedFrame { mark, to, value });
            } else {
                self.deliver(&to, &value);
            }
        }
        // The last event frame of a step carries the game's current `v` (events nobody was
        // listening to are not encoded, so only the end of the step can be compared).
        for (gid, v) in step_last {
            let live_v = self
                .handles
                .get(&gid)
                .and_then(|&h| self.core.view(h))
                .map(|view| view.v);
            self.check(
                live_v == Some(v),
                &format!("game {gid}: last event frame v {v} differs from the game's {live_v:?}"),
            );
            self.last_v.insert(gid, v);
        }
        if let Some(wake) = fx.next_wake {
            let wake = wake.max(self.now);
            if self.ticks.insert(wake) {
                self.at(wake, Ev::Tick);
            }
        }
        self.release_gated();
    }

    /// `start` waits for its game's `Create` record and `end` for its `End` record.
    fn check_gate(&self, gate: Option<u64>, value: &Value) {
        let t = value["t"].as_str().unwrap_or("");
        if !matches!(t, "start" | "end") {
            return;
        }
        let gid = GameId::parse(value["d"]["g"].as_str().unwrap())
            .unwrap()
            .get();
        let Some(gate) = gate else {
            self.fail(&format!("{t} frame of game {gid} is not gated"));
        };
        let index = self.base + usize::try_from(gate).unwrap() - 1;
        let gated_on_own_record = match (t, self.journal.get(index)) {
            ("start", Some(JournalRec::Create(c))) => c.game_id == gid,
            ("end", Some(JournalRec::End(e))) => e.game_id == gid,
            _ => false,
        };
        self.check(
            gated_on_own_record,
            &format!("{t} frame of game {gid} is gated on the wrong record"),
        );
    }

    /// Has the game's `End` record been committed?
    fn end_durable(&self, gid: u64) -> bool {
        self.journal
            .iter()
            .take(self.committed)
            .any(|r| matches!(r, JournalRec::End(e) if e.game_id == gid))
    }

    fn journal_record(&mut self, rec: &JournalRec) {
        match rec {
            JournalRec::Create(_) | JournalRec::Snapshot(_) => {}
            JournalRec::Move(m) => {
                let (key, value) = self.check_move_record(m);
                self.shadow.insert(key, value);
            }
            JournalRec::End(e) => {
                let n = self.end_records.entry(e.game_id).or_insert(0);
                *n += 1;
                let n = *n;
                self.check(n == 1, &format!("game {} journaled End twice", e.game_id));
            }
        }
        self.journal.push(rec.clone());
    }

    /// A journaled move is exactly the live game's move at that ply with the live stored clock.
    fn check_move_record(&self, m: &MoveRec) -> ((u64, usize), u32) {
        let handle = self.handles.get(&m.game_id).copied();
        let view = handle.and_then(|h| self.core.view(h));
        let Some(view) = view else {
            self.fail("Move record for a game that is not live");
        };
        self.check(
            view.game.ply() == m.ply,
            "Move record ply differs from the live game",
        );
        self.check(
            view.game.moves().last() == Some(&m.packed_move),
            "Move record differs from the live move",
        );
        let mover = if m.ply % 2 == 1 {
            Color::White
        } else {
            Color::Black
        };
        self.check(
            u32::try_from(view.clock.remaining(mover)).ok() == Some(m.clk_after_cs),
            "Move record clock differs from the live stored clock",
        );
        // Shadow clock: the mover's stored time never rises by more than the increment, and
        // the other side's stored time does not move at all.
        let start = u32::try_from(
            ClockConfig::new(view.header.initial_cs, view.header.increment_cs).start_cs(),
        )
        .unwrap_or(0);
        let side = usize::from(mover == Color::Black);
        let before = |s: usize| self.shadow.get(&(m.game_id, s)).copied().unwrap_or(start);
        self.check(
            m.clk_after_cs <= before(side) + view.header.increment_cs,
            "a stored clock rose by more than the increment",
        );
        self.check(
            u32::try_from(view.clock.remaining(!mover)).ok() == Some(before(1 - side)),
            "the other side's stored clock changed on a move",
        );
        ((m.game_id, side), m.clk_after_cs)
    }

    fn notice(&mut self, notice: &Notice) {
        match notice {
            Notice::Created { game_id, handle } | Notice::Recovered { game_id, handle } => {
                self.handles.insert(*game_id, *handle);
                self.last_v.insert(*game_id, 0);
            }
            Notice::Bound {
                conn,
                game_id,
                handle,
            } => {
                if let (Some(&gi), Some(&Owner::Player(g, s))) =
                    (self.by_id.get(game_id), self.conn_owner.get(conn))
                    && gi == g
                {
                    self.games[g].bots[s].handle = Some(*handle);
                }
            }
            Notice::Evicted { game_id, handle } => {
                self.evicted.push((*game_id, *handle));
                self.handles.remove(game_id);
            }
            Notice::SubRefused { .. } => {}
            Notice::SubMiss { .. } => self.fail("the sim never asks for an archived game"),
            Notice::EndDurable { .. } => self.fail("EndDurable must travel gated"),
            Notice::CreateRefused { game_id, why } => {
                self.fail(&format!("create of {game_id} refused: {why:?}"));
            }
            Notice::RecoverRefused { game_id, why } => {
                self.fail(&format!("recover of {game_id} refused: {why:?}"));
            }
            Notice::RecoverFailed { game_id, error } => {
                self.fail(&format!("recover of {game_id} failed: {error}"));
            }
        }
    }

    fn count(&mut self, key: String) {
        *self.stats.entry(key).or_insert(0) += 1;
    }

    fn check_frame(&mut self, v: &Value, step_last: &mut HashMap<u64, u32>) {
        let t = v["t"].as_str().unwrap_or("");
        let d = &v["d"];
        match t {
            "end" => self.count(format!("end:{}", d["st"].as_str().unwrap_or("?"))),
            "err" => self.count(format!("err:{}", d["c"].as_str().unwrap_or("?"))),
            other => self.count(format!("frame:{other}")),
        }
        let Some(gid) = d["g"]
            .as_str()
            .and_then(|g| GameId::parse(g).ok())
            .map(GameId::get)
        else {
            return;
        };
        if matches!(t, "move" | "offer" | "end") {
            let value = u32::try_from(d["v"].as_u64().unwrap_or(u64::MAX)).unwrap_or(u32::MAX);
            match step_last.get(&gid) {
                Some(&prev) => self.check(
                    value == prev + 1,
                    &format!("game {gid}: event {t} has v {value} after {prev} in one step"),
                ),
                None => {
                    let last = self.last_v.get(&gid).copied().unwrap_or(0);
                    self.check(
                        value > last,
                        &format!(
                            "game {gid}: event {t} has v {value}, not above the previous {last}"
                        ),
                    );
                }
            }
            step_last.insert(gid, value);
        }
        if t == "full" {
            let value = u32::try_from(d["v"].as_u64().unwrap_or(u64::MAX)).unwrap_or(u32::MAX);
            let live_v = self
                .handles
                .get(&gid)
                .and_then(|&h| self.core.view(h))
                .map(|view| view.v);
            self.check(
                live_v == Some(value),
                &format!("game {gid}: full has v {value}, game is at {live_v:?}"),
            );
            self.last_v.insert(gid, value);
        }
        if t == "end" {
            let n = self.end_frames.entry(gid).or_insert(0);
            *n += 1;
            let n = *n;
            self.check(n == 1, &format!("game {gid}: two end frames"));
        }
        if matches!(t, "move" | "end" | "full" | "clock") {
            for side in ["w", "b"] {
                let cs = d["c"][side].as_i64().unwrap_or(-1);
                self.check(
                    cs >= 0,
                    &format!("game {gid}: negative or missing clock in {t}"),
                );
            }
        }
    }

    fn release_gated(&mut self) {
        let committed = self.committed;
        let mut released = Vec::new();
        self.gated_notices.retain(|&(mark, gid)| {
            let due = mark <= committed;
            if due {
                released.push(gid);
            }
            !due
        });
        for gid in released {
            self.check(
                self.end_durable(gid),
                &format!("EndDurable of game {gid} released before its End is committed"),
            );
            let first = self.end_durable_seen.insert(gid);
            self.check(first, &format!("EndDurable of game {gid} released twice"));
        }
        let mut i = 0;
        while i < self.gated.len() {
            if self.gated[i].mark <= committed {
                let frame = self.gated.remove(i);
                // Addressed when emitted: a socket that went away while the frame waited for the
                // journal is simply not reached (the real sink answers `Gone`).
                let to: Vec<ConnRef> = frame
                    .to
                    .iter()
                    .copied()
                    .filter(|c| !self.shard_gone.contains(c))
                    .collect();
                self.deliver(&to, &frame.value);
            } else {
                i += 1;
            }
        }
    }

    fn deliver(&mut self, to: &[ConnRef], value: &Value) {
        let reveals_result =
            value["t"] == "end" || (value["t"] == "full" && value["d"]["st"] != "started");
        if reveals_result {
            let gid = GameId::parse(value["d"]["g"].as_str().unwrap())
                .unwrap()
                .get();
            self.check(
                self.end_durable(gid),
                &format!("result of game {gid} sent before its End is committed"),
            );
        }
        if value["t"] == "start" {
            let gid = GameId::parse(value["d"]["g"].as_str().unwrap())
                .unwrap()
                .get();
            let durable = self
                .journal
                .iter()
                .take(self.committed)
                .any(|r| matches!(r, JournalRec::Create(c) if c.game_id == gid));
            self.check(
                durable,
                &format!("start of game {gid} sent before its Create is committed"),
            );
        }
        for &conn in to {
            self.check(
                !self.shard_gone.contains(&conn),
                &format!("frame {} sent to a socket after its ConnGone", value["t"]),
            );
            if self.dead.contains(&conn) {
                continue;
            }
            match self.conn_owner.get(&conn).copied() {
                Some(Owner::Player(gi, si)) => self.bot_receive(gi, si, value),
                Some(Owner::Spectator(_)) | None => {}
            }
        }
    }

    // ---- bots ------------------------------------------------------------------------

    fn side_color(si: usize) -> Color {
        if si == 0 { Color::White } else { Color::Black }
    }

    fn median_cs(&self, gi: usize, si: usize) -> f64 {
        let g = &self.games[gi];
        let div = if g.bots[si].slow {
            SLOW_MEDIAN_DIV
        } else {
            FAST_MEDIAN_DIV
        };
        (f64::from(g.initial_cs) / div).max(8.0)
    }

    fn schedule_think(&mut self, gi: usize, si: usize) {
        let bot = &self.games[gi].bots[si];
        if bot.over || bot.scheduled || bot.conn.is_none() || bot.away || bot.handle.is_none() {
            return;
        }
        if bot.mirror.turn() != Self::side_color(si) {
            return;
        }
        let median = self.median_cs(gi, si);
        let delay = self.rng.lognormal_cs(median, 0.7);
        let bot = &mut self.games[gi].bots[si];
        bot.scheduled = true;
        let epoch = bot.epoch;
        self.at(
            self.now + delay,
            Ev::Think {
                game: gi,
                side: si,
                epoch,
            },
        );
    }

    fn bot_receive(&mut self, gi: usize, si: usize, f: &Value) {
        let d = &f["d"];
        match f["t"].as_str().unwrap_or("") {
            "start" => {
                self.games[gi].bots[si].epoch += 1;
                self.schedule_think(gi, si);
            }
            "full" => {
                let bot = &mut self.games[gi].bots[si];
                let mut mirror = Game::new();
                let moves = d["moves"].as_str().unwrap_or("");
                for uci in moves.split_whitespace() {
                    let packed =
                        game::parse_uci(mirror.position(), uci).expect("full moves replay");
                    let by = mirror.turn();
                    mirror
                        .apply(Cmd::Move { by, packed })
                        .expect("full moves replay");
                }
                bot.mirror = mirror;
                bot.v = u32::try_from(d["v"].as_u64().unwrap()).unwrap();
                bot.over = d["st"] != "started";
                bot.opp_offer = d["off"]
                    .as_str()
                    .is_some_and(|c| c != if si == 0 { "w" } else { "b" });
                bot.scheduled = false;
                bot.epoch += 1;
                self.schedule_think(gi, si);
            }
            "move" => {
                let mut resync = false;
                let (ack, my_move) = {
                    let bot = &mut self.games[gi].bots[si];
                    let v = u32::try_from(d["v"].as_u64().unwrap()).unwrap();
                    resync = resync || v != bot.v + 1;
                    bot.v = v;
                    let by = bot.mirror.turn();
                    let applied = game::parse_uci(bot.mirror.position(), d["u"].as_str().unwrap())
                        .ok()
                        .and_then(|p| {
                            bot.mirror
                                .apply(Cmd::Move { by, packed: p })
                                .ok()
                                .map(|_| p)
                        });
                    match applied {
                        Some(p) => (Some((bot.mirror.ply(), p)), by == Self::side_color(si)),
                        None => {
                            resync = true;
                            (None, false)
                        }
                    }
                };
                if let (Some((ply, packed)), true) = (ack, my_move) {
                    self.acked.push((self.games[gi].id, ply, packed));
                }
                if resync {
                    self.request_resync(gi, si);
                } else {
                    let bot = &mut self.games[gi].bots[si];
                    bot.scheduled = false;
                    bot.epoch += 1;
                    self.schedule_think(gi, si);
                }
            }
            "offer" => {
                let bot = &mut self.games[gi].bots[si];
                bot.v = u32::try_from(d["v"].as_u64().unwrap()).unwrap();
                let by_me = d["by"] == if si == 0 { "w" } else { "b" };
                bot.opp_offer = d["on"] == true && !by_me;
            }
            "end" => {
                let bot = &mut self.games[gi].bots[si];
                bot.over = true;
                bot.epoch += 1;
            }
            "presence" => {
                // The opponent is away: claim the win once the window has passed.
                if let (Some(secs), Some(conn), Some(game)) = (
                    d["claim"].as_u64(),
                    self.games[gi].bots[si].conn,
                    self.games[gi].bots[si].handle,
                ) && !self.games[gi].bots[si].over
                    && self.rng.chance(600)
                {
                    let at = self.now + secs * 100 + self.rng.range(0, 30);
                    let input = Input::Act {
                        conn,
                        game,
                        action: Action::ClaimAbandon,
                    };
                    self.at(at, Ev::Send(conn, input));
                }
            }
            "err" => {
                let code = d["c"].as_str().unwrap_or("");
                if matches!(code, "illegal" | "badmove" | "paused" | "turn") {
                    self.games[gi].bots[si].scheduled = false;
                    self.schedule_think(gi, si);
                }
                if code == "gone" {
                    self.games[gi].bots[si].over = true;
                }
            }
            _ => {}
        }
    }

    fn request_resync(&mut self, gi: usize, si: usize) {
        let bot = &self.games[gi].bots[si];
        if let (Some(conn), Some(game), false) = (bot.conn, bot.handle, bot.away) {
            let v = bot.v;
            self.send(conn, Input::Resync { conn, game, v });
        }
    }

    fn think(&mut self, gi: usize, si: usize, epoch: u64) {
        {
            let bot = &mut self.games[gi].bots[si];
            if bot.epoch != epoch {
                return;
            }
            bot.scheduled = false;
            if bot.over || bot.away {
                return;
            }
        }
        let (Some(conn), Some(handle)) =
            (self.games[gi].bots[si].conn, self.games[gi].bots[si].handle)
        else {
            return;
        };
        let color = Self::side_color(si);
        let ply = self.games[gi].bots[si].mirror.ply();
        if self.games[gi].bots[si].mirror.turn() != color {
            return;
        }
        // Random disconnects.
        if self.rng.chance(15) {
            self.at(self.now, Ev::Disconnect { game: gi, side: si });
            return;
        }
        // Side actions.
        let roll = self.rng.below(1000);
        let action = if ply < 2 && roll < 40 {
            Some(Action::Abort)
        } else if ply >= 2 && roll < 12 {
            Some(Action::Resign)
        } else if ply >= 2 && roll < 40 {
            Some(Action::DrawOffer)
        } else if self.games[gi].bots[si].opp_offer && roll < 450 {
            Some(if roll < 350 {
                Action::DrawAccept
            } else {
                Action::DrawDecline
            })
        } else if (985..995).contains(&roll) {
            Some(Action::Flag)
        } else if roll >= 995 && ply >= 2 {
            Some(Action::ClaimAbandon)
        } else if self.games[gi].bots[si].mirror.claimable().is_some() && roll < 600 {
            Some(Action::ClaimDraw)
        } else if ply >= MAX_PLY_BEFORE_RESIGN {
            Some(Action::Resign)
        } else {
            None
        };
        if let Some(action) = action {
            self.send(
                conn,
                Input::Act {
                    conn,
                    game: handle,
                    action,
                },
            );
            if self.rng.chance(30) {
                let at = self.now + self.rng.range(1, 40);
                self.at(
                    at,
                    Ev::Send(
                        conn,
                        Input::Act {
                            conn,
                            game: handle,
                            action,
                        },
                    ),
                );
            }
        }
        // The move.
        let bot = &self.games[gi].bots[si];
        let legal = bot.mirror.legal_moves();
        if legal.is_empty() {
            return;
        }
        let shuffle = if self.games[gi].shuffle {
            let candidates = if si == 0 {
                ["g1f3", "f3g1"]
            } else {
                ["g8f6", "f6g8"]
            };
            let mirror = &self.games[gi].bots[si].mirror;
            candidates
                .iter()
                .find_map(|c| game::parse_uci(mirror.position(), c).ok())
        } else {
            None
        };
        let packed = if self.rng.chance(20) {
            self.rng.next() as u16 & 0x7fff
        } else if let Some(packed) = shuffle {
            packed
        } else {
            legal[self.rng.below(legal.len() as u64) as usize]
        };
        let mv = match (self.rng.chance(300), game::format_uci(packed)) {
            (true, Ok(text)) => MoveSpec::Uci(UciBuf::new(&text).unwrap()),
            _ => MoveSpec::Packed(packed),
        };
        let input = Input::Move(MoveIn {
            conn,
            game: handle,
            mv,
            recv_cs: self.now,
            lag_claim_cs: self.rng.chance(500).then(|| self.rng.range(0, 40) as u32),
            server_rtt_cs: self.rng.chance(700).then(|| self.rng.range(0, 30) as u32),
            expected_v: self.rng.chance(400).then_some(self.games[gi].bots[si].v),
        });
        self.send(conn, input.clone());
        if self.rng.chance(30) {
            let at = self.now + self.rng.range(1, 60);
            self.at(at, Ev::Send(conn, input));
        }
        // Wait for the ack; if the shard never answers (lost to a race), think again later.
        let median = self.median_cs(gi, si);
        let retry = self.rng.lognormal_cs(median * 3.0, 0.5) + 60;
        let bot = &mut self.games[gi].bots[si];
        bot.scheduled = true;
        let epoch = bot.epoch;
        self.at(
            self.now + retry,
            Ev::Think {
                game: gi,
                side: si,
                epoch,
            },
        );
    }

    fn disconnect(&mut self, gi: usize, si: usize) {
        let bot = &self.games[gi].bots[si];
        let Some(conn) = bot.conn else { return };
        if bot.away || bot.over {
            return;
        }
        let flicker = self.rng.chance(500);
        let max_away = if self.rng.chance(200) { 6_500 } else { 600 };
        let back = self.now + self.rng.range(5, max_away);
        let bot = &mut self.games[gi].bots[si];
        bot.epoch += 1;
        bot.scheduled = false;
        let epoch = bot.epoch;
        if flicker {
            bot.away = true;
            // The presence monitor reports the flicker after the socket's pending messages.
            let delay = self.rng.range(0, 12);
            let last = self.conn_last.get(&conn).copied().unwrap_or(0);
            let arrive = (self.now + delay).max(last);
            self.conn_last.insert(conn, arrive);
            self.at(arrive, Ev::Deliver(Input::ConnGone { conn }));
        } else {
            bot.conn = None;
            self.close_socket(conn);
        }
        self.at(
            back,
            Ev::Reconnect {
                game: gi,
                side: si,
                epoch,
            },
        );
    }

    fn reconnect(&mut self, gi: usize, si: usize, epoch: u64) {
        let bot = &self.games[gi].bots[si];
        if bot.epoch != epoch || bot.over || bot.absent {
            return;
        }
        if bot.away {
            let conn = bot.conn.unwrap();
            self.games[gi].bots[si].away = false;
            let last = self.conn_last.get(&conn).copied().unwrap_or(0);
            let arrive = (self.now + self.rng.range(0, 12)).max(last);
            self.conn_last.insert(conn, arrive);
            self.at(arrive, Ev::Deliver(Input::ConnBack { conn }));
            return;
        }
        let conn = self.new_conn(Owner::Player(gi, si));
        let (game_id, user) = (self.games[gi].id, self.games[gi].bots[si].user);
        let bot = &mut self.games[gi].bots[si];
        bot.conn = Some(conn);
        bot.handle = None;
        self.send(
            conn,
            Input::Subscribe {
                conn,
                game_id,
                user: Some(user),
                guest: false,
            },
        );
    }

    fn spec_join(&mut self, gi: usize) {
        let conn = self.new_conn(Owner::Spectator(gi));
        let game_id = self.games[gi].id;
        self.games[gi].specs.push(conn);
        self.send(
            conn,
            Input::Subscribe {
                conn,
                game_id,
                user: None,
                guest: false,
            },
        );
        if self.rng.chance(600) {
            let at = self.now + self.rng.range(20, 3_000);
            self.at(at, Ev::SpecLeave(gi));
        }
    }

    fn spec_leave(&mut self, gi: usize) {
        if let Some(conn) = self.games[gi].specs.pop() {
            self.close_socket(conn);
        }
    }

    // ---- the event loop --------------------------------------------------------------

    fn create_game(&mut self, gi: usize) {
        let w = self.new_conn(Owner::Player(gi, 0));
        let b = self.new_conn(Owner::Player(gi, 1));
        let g = &self.games[gi];
        let header = CreateRec {
            game_id: g.id,
            white: g.bots[0].user,
            black: g.bots[1].user,
            initial_cs: g.initial_cs,
            increment_cs: g.inc_cs,
            rated: true,
            perf: 1,
            start_ms: self.now * 10,
            flags: 0,
            source_id: 0,
        };
        let white = self.player_init(gi, 0, Some(w));
        let black = self.player_init(gi, 1, Some(b));
        self.games[gi].bots[0].conn = Some(w);
        self.games[gi].bots[1].conn = Some(b);
        self.step_shard(Input::CreateGame(Box::new(CreateGame {
            header,
            white,
            black,
        })));
    }

    fn run_event(&mut self, ev: Ev) {
        match ev {
            Ev::Create(gi) => self.create_game(gi),
            Ev::Think { game, side, epoch } => self.think(game, side, epoch),
            Ev::Disconnect { game, side } => self.disconnect(game, side),
            Ev::Reconnect { game, side, epoch } => self.reconnect(game, side, epoch),
            Ev::SpecJoin(gi) => self.spec_join(gi),
            Ev::SpecLeave(gi) => self.spec_leave(gi),
            Ev::Send(conn, input) => self.send(conn, input),
            Ev::SendClose(conn) => {
                self.step_shard(Input::ConnGone { conn });
                self.shard_gone.insert(conn);
                if let Some(Owner::Player(..)) | Some(Owner::Spectator(_)) =
                    self.conn_owner.get(&conn)
                {
                    self.free_idx.push(conn.idx);
                }
            }
            Ev::Deliver(input) => {
                match &input {
                    Input::ConnGone { conn } => {
                        self.step_shard(input.clone());
                        self.shard_gone.insert(*conn);
                    }
                    Input::ConnBack { conn } => {
                        self.shard_gone.remove(conn);
                        self.step_shard(input.clone());
                    }
                    _ => self.step_shard(input),
                };
            }
            Ev::Tick => {
                self.ticks.remove(&self.now);
                self.step_shard(Input::Tick);
            }
            Ev::Commit => {
                let len = self.journal.len();
                self.committed = if self.rng.chance(700) || len == self.committed {
                    len
                } else {
                    self.rng.range(self.committed as u64, len as u64) as usize
                };
                self.release_gated();
                let next = self.now + self.rng.range(1, 6);
                self.at(next, Ev::Commit);
            }
            Ev::SnapshotTick => {
                let begin = self.snap_wrapped;
                self.step_shard(Input::Snapshot { limit: 3, begin });
                let next = self.now + self.rng.range(100, 500);
                self.at(next, Ev::SnapshotTick);
            }
            Ev::Probe => self.probe(),
            Ev::Crash => self.crashed = true,
        }
    }

    /// A move on the handle of an evicted game reaches nothing.
    fn probe(&mut self) {
        if !self.evicted.is_empty() {
            let (_, handle) = self.evicted[self.rng.below(self.evicted.len() as u64) as usize];
            let live: Vec<ConnRef> = self
                .conn_owner
                .keys()
                .filter(|c| !self.dead.contains(c) && !self.shard_gone.contains(c))
                .copied()
                .collect();
            if !live.is_empty() {
                let conn = live[self.rng.below(live.len() as u64) as usize];
                let fingerprint = |sim: &Sim| -> Vec<(u64, u32, u32)> {
                    let mut all: Vec<_> = sim
                        .handles
                        .iter()
                        .filter_map(|(&id, &h)| sim.core.view(h).map(|v| (id, v.game.ply(), v.v)))
                        .collect();
                    all.sort_unstable();
                    all
                };
                let before = fingerprint(self);
                let mut fx = Effects::default();
                let input = Input::Move(MoveIn {
                    conn,
                    game: handle,
                    mv: MoveSpec::Packed(12 | (28 << 6)),
                    recv_cs: self.now,
                    lag_claim_cs: None,
                    server_rtt_cs: None,
                    expected_v: None,
                });
                self.core.step_into(self.now, input, &mut fx);
                self.check(
                    fx.journal.is_empty() && fx.ended.is_empty(),
                    "stale handle produced records",
                );
                self.check(
                    fx.frames.len() == 1,
                    "stale handle produced more than one frame",
                );
                self.check(
                    fx.targets(fx.frames[0].to) == [conn],
                    "stale handle error went elsewhere",
                );
                let v: Value = serde_json::from_slice(&fx.frames[0].bytes).unwrap();
                self.check(
                    v["d"]["c"] == "gone",
                    "stale handle was not answered with err gone",
                );
                self.check(before == fingerprint(self), "stale handle changed a game");
                if let Some(wake) = fx.next_wake
                    && self.ticks.insert(wake.max(self.now))
                {
                    self.at(wake.max(self.now), Ev::Tick);
                }
            }
        }
        let next = self.now + self.rng.range(300, 900);
        if !self.queue.is_empty() {
            self.at(next, Ev::Probe);
        }
    }

    /// Runs until the queue is empty, the crash, or `limit` virtual centiseconds.
    fn run(&mut self, limit: u64) {
        while let Some(((t, _), ev)) = self.queue.pop_first() {
            if t > limit {
                self.fail("simulation did not settle");
            }
            self.now = t;
            let background = matches!(ev, Ev::Commit | Ev::SnapshotTick | Ev::Probe);
            self.run_event(ev);
            if self.crashed {
                return;
            }
            // Background events keep re-arming; stop when only they remain.
            if background && self.only_background() {
                self.queue.clear();
            }
        }
    }

    fn only_background(&self) -> bool {
        self.queue
            .values()
            .all(|e| matches!(e, Ev::Commit | Ev::SnapshotTick | Ev::Probe))
    }

    // ---- crash and recovery ----------------------------------------------------------

    fn crash_and_recover(&mut self) {
        let committed: Vec<JournalRec> = self.journal[..self.committed].to_vec();
        let mut report = CrashReport::default();

        #[derive(Default)]
        struct Log {
            create: Option<CreateRec>,
            snapshot: Option<(usize, SnapshotRec)>,
            moves: Vec<(usize, MoveRec)>,
            ended: bool,
        }
        let mut logs: BTreeMap<u64, Log> = BTreeMap::new();
        for (i, rec) in committed.iter().enumerate() {
            match rec {
                JournalRec::Create(c) => {
                    logs.entry(c.game_id).or_default().create = Some(c.clone())
                }
                JournalRec::Snapshot(s) => {
                    logs.entry(s.game_id()).or_default().snapshot = Some((i, s.clone()))
                }
                JournalRec::Move(m) => logs
                    .entry(m.game_id)
                    .or_default()
                    .moves
                    .push((i, m.clone())),
                JournalRec::End(e) => logs.entry(e.game_id).or_default().ended = true,
            }
        }

        // Rotation: for some games the table that held `Create` and the early moves was
        // deleted; the newest snapshot (which repeats the header) is all that is left.
        for log in logs.values_mut() {
            if log.snapshot.is_some() && self.rng.chance(500) {
                log.create = None;
                self.count("rotated".to_owned());
            }
        }

        // Live truth at the crash.
        struct Live {
            moves: Vec<u16>,
            fen: String,
            stored: [i32; 2],
            /// A finished game's stored clocks were settled by its end (a flag zeroes one).
            finished: bool,
        }
        let mut live: HashMap<u64, Live> = HashMap::new();
        for (&id, &h) in &self.handles {
            if let Some(view) = self.core.view(h) {
                live.insert(
                    id,
                    Live {
                        moves: view.game.moves().to_vec(),
                        fen: view.game.fen(),
                        stored: [
                            view.clock.remaining(Color::White),
                            view.clock.remaining(Color::Black),
                        ],
                        finished: view.finished,
                    },
                );
            }
        }

        // The restarted process: a fresh core and a monotonic clock that restarts later.
        let mut core = ShardCore::new(ShardConfig::default());
        let restart = self.now + 5_000;
        let mut recovered_ids = Vec::new();
        let mut expected: HashMap<u64, (Vec<u16>, [u32; 2])> = HashMap::new();
        for log in logs.values() {
            let header = log
                .create
                .clone()
                .or_else(|| log.snapshot.as_ref().map(|(_, s)| s.header.clone()));
            let Some(header) = header else {
                continue;
            };
            if log.ended {
                continue;
            }
            let (snap, tail): (Option<&SnapshotRec>, Vec<MoveRec>) = match &log.snapshot {
                Some((at, s)) => (
                    Some(s),
                    log.moves
                        .iter()
                        .filter(|(i, _)| i > at)
                        .map(|(_, m)| m.clone())
                        .collect(),
                ),
                None => (None, log.moves.iter().map(|(_, m)| m.clone()).collect()),
            };
            self.recover_one(
                &mut core,
                restart,
                header,
                snap,
                &tail,
                &mut recovered_ids,
                &mut expected,
            );
        }
        report.live_at_crash = live.len();
        report.recovered = recovered_ids.len();

        // Every game that was live and committed is recovered; everything recovered was live.
        for (&id, log) in &logs {
            if (log.create.is_some() || log.snapshot.is_some()) && !log.ended {
                self.check(
                    recovered_ids.contains(&id),
                    &format!("game {id} with a committed Create and no End was not recovered"),
                );
            }
        }
        for id in &recovered_ids {
            let (moves, clocks) = &expected[id];
            let Some(live) = live.get(id) else {
                self.fail(&format!("recovered game {id} was not live at the crash"));
            };
            let n = moves.len();
            let log = &logs[id];
            let highest = log
                .moves
                .iter()
                .map(|(_, m)| m.ply as usize)
                .chain(log.snapshot.iter().map(|(_, s)| s.moves.len()))
                .max()
                .unwrap_or(0);
            self.check(
                n == highest,
                &format!("game {id}: recovered ply {n} is not the highest committed ply {highest}"),
            );
            self.check(
                n <= live.moves.len(),
                "recovered more moves than the live game had",
            );
            self.check(
                live.moves[..n] == moves[..],
                &format!("game {id}: recovered moves are not the live prefix"),
            );
            let handle = core.handle_of(*id).unwrap();
            let view = core.view(handle).unwrap();
            self.check(
                view.game.moves() == &live.moves[..n],
                "recovered game differs from the committed prefix",
            );
            let replay = Game::from_moves(&live.moves[..n]).unwrap();
            self.check(
                view.game.fen() == replay.fen(),
                "recovered position differs",
            );
            if n == live.moves.len() {
                self.check(
                    view.game.fen() == live.fen,
                    "fully committed game differs from the live position",
                );
            }
            let header = view.header;
            let start = ClockConfig::new(header.initial_cs, header.increment_cs).start_cs();
            for (i, color) in [Color::White, Color::Black].into_iter().enumerate() {
                let rem = view.clock.remaining(color);
                self.check(rem >= 0, "negative recovered clock");
                // Never above what the side could have: its start plus every increment.
                let own_moves = (n + 1 - i) / 2;
                self.check(
                    i64::from(rem)
                        <= i64::from(start) + i64::from(header.increment_cs) * own_moves as i64,
                    "recovered clock above start plus increments",
                );
                if n == live.moves.len() && !live.finished {
                    self.check(
                        rem == live.stored[i],
                        "a fully committed game's recovered clock differs from the live stored one",
                    );
                }
                self.check(u32::try_from(rem).ok() == Some(clocks[i]), &format!("game {id}: recovered clock of side {i} is not the value after its last journaled move"));
            }
            self.check(
                view.clock.running().is_none(),
                "recovered clock is running before the side to move returned",
            );
            // Every acked move that was committed is present.
            for &(gid, ply, packed) in &self.acked {
                if gid == *id && (ply as usize) <= n {
                    self.check(
                        moves[ply as usize - 1] == packed,
                        "an acked and committed move is missing",
                    );
                    report.acked_committed_checked += 1;
                }
            }
        }
        self.crash_report = Some(report);

        // Restart the world around the recovered core.
        self.core = core;
        self.journal = committed;
        self.committed = self.journal.len();
        self.base = self.journal.len();
        self.queue.clear();
        self.gated.clear();
        self.gated_notices.clear();
        self.ticks.clear();
        self.dead = self.conn_owner.keys().copied().collect();
        self.shard_gone.clear();
        self.conn_last.clear();
        self.end_frames.clear();
        self.ended_fx.clear();
        self.end_records.clear();
        self.evicted.clear();
        self.handles.clear();
        self.last_v.clear();
        self.now = restart;
        self.crashed = false;
        self.snap_wrapped = true;
        self.shadow.clear();
        for (id, (_, clocks)) in &expected {
            for (side, &cs) in clocks.iter().enumerate() {
                self.shadow.insert((*id, side), cs);
            }
        }
        for id in &recovered_ids {
            let handle = self.core.handle_of(*id).unwrap();
            self.handles.insert(*id, handle);
        }
        for fx in std::mem::take(&mut self.recover_fx) {
            self.after_step(&fx);
        }
        // The recovery step itself may have scheduled timers.
        let mut fx = Effects::default();
        self.core.step_into(self.now, Input::Tick, &mut fx);
        self.after_step(&fx);
        for &id in &recovered_ids {
            let gi = self.by_id[&id];
            for si in 0..2 {
                let bot = &mut self.games[gi].bots[si];
                bot.conn = None;
                bot.away = false;
                bot.handle = None;
                bot.over = false;
                bot.scheduled = false;
                bot.epoch += 1;
                bot.opp_offer = false;
                bot.absent = self.rng.chance(150);
            }
            self.games[gi].specs.clear();
            for si in 0..2 {
                if !self.games[gi].bots[si].absent {
                    let epoch = self.games[gi].bots[si].epoch;
                    let at = self.now + self.rng.range(0, 800);
                    self.at(
                        at,
                        Ev::Reconnect {
                            game: gi,
                            side: si,
                            epoch,
                        },
                    );
                }
            }
            if self.rng.chance(300) {
                let at = self.now + self.rng.range(0, 800);
                self.at(at, Ev::SpecJoin(gi));
            }
        }
        // Games that did not survive take no part any more.
        for gi in 0..self.games.len() {
            if !recovered_ids.contains(&self.games[gi].id) {
                for bot in &mut self.games[gi].bots {
                    bot.over = true;
                    bot.conn = None;
                }
            }
        }
        self.at(self.now + 1, Ev::Commit);
        self.at(self.now + 100, Ev::SnapshotTick);
        self.at(self.now + 500, Ev::Probe);
    }

    #[allow(clippy::too_many_arguments)]
    fn recover_one(
        &mut self,
        core: &mut ShardCore,
        now: u64,
        header: CreateRec,
        snapshot: Option<&SnapshotRec>,
        tail: &[MoveRec],
        recovered: &mut Vec<u64>,
        expected: &mut HashMap<u64, (Vec<u16>, [u32; 2])>,
    ) {
        let id = header.game_id;
        let gi = self.by_id[&id];
        let start =
            u32::try_from(ClockConfig::new(header.initial_cs, header.increment_cs).start_cs())
                .unwrap_or(0);
        let snap = snapshot.cloned().unwrap_or_else(|| SnapshotRec {
            white_cs: start,
            black_cs: start,
            header: header.clone(),
            moves: Vec::new(),
            clk_cs: Vec::new(),
            status: CStatus::Started,
        });
        // Expected state: the snapshot's moves plus the contiguous tail after it.
        let mut moves = snap.moves.clone();
        let mut clocks = [snap.white_cs, snap.black_cs];
        for rec in tail {
            if rec.ply as usize == moves.len() + 1 {
                moves.push(rec.packed_move);
                clocks[(rec.ply as usize + 1) % 2] = rec.clk_after_cs;
            }
        }
        let fx = core.step(
            now,
            Input::Recover(Box::new(RecoverIn {
                snapshot: snap,
                tail: tail.to_vec(),
                white: self.player_init(gi, 0, None),
                black: self.player_init(gi, 1, None),
            })),
        );
        for notice in &fx.notices {
            match notice {
                Notice::Recovered { .. } => {
                    recovered.push(id);
                    expected.insert(id, (moves.clone(), clocks));
                    // The recovery journaled the game again: the same moves and clocks.
                    let own: Vec<&SnapshotRec> = fx
                        .journal
                        .iter()
                        .filter_map(|r| match r {
                            JournalRec::Snapshot(s) if s.game_id() == id => Some(s),
                            _ => None,
                        })
                        .collect();
                    let [again] = own.as_slice() else {
                        self.fail(&format!(
                            "game {id}: recovery journaled {} snapshots",
                            own.len()
                        ));
                    };
                    self.check(
                        again.moves == moves && [again.white_cs, again.black_cs] == clocks,
                        &format!(
                            "game {id}: the recovery snapshot differs from the recovered game"
                        ),
                    );
                }
                Notice::RecoverFailed { error, .. } => {
                    self.fail(&format!("recover of {id} failed: {error}"))
                }
                other => self.fail(&format!("unexpected recover notice {other:?}")),
            }
        }
        self.recover_fx.push(fx);
    }

    fn final_checks(&mut self) {
        // Durable log: at most one End per game, and a Create before any Move.
        let mut ends: HashMap<u64, u32> = HashMap::new();
        for rec in &self.journal[..self.committed] {
            if let JournalRec::End(e) = rec {
                *ends.entry(e.game_id).or_insert(0) += 1;
            }
        }
        for (id, n) in ends {
            self.check(n == 1, &format!("game {id}: {n} durable End records"));
        }
    }
}

fn run_seed(seed: u64, games: usize) -> (CrashReport, BTreeMap<String, u64>) {
    let mut sim = Sim::new(seed, games, true);
    sim.run(2_000_000);
    let mut report = CrashReport::default();
    if sim.crashed {
        sim.crash_and_recover();
        report = sim.crash_report.unwrap_or_default();
        sim.run(4_000_000);
    }
    sim.final_checks();
    (report, sim.stats)
}

fn seeds_from_env(default: u64) -> u64 {
    std::env::var("SIM_SEEDS")
        .ok()
        .and_then(|s| s.parse().ok())
        .unwrap_or(default)
}

fn run_many(seeds: u64, games: usize) {
    let mut recovered = 0;
    let mut checked = 0;
    let mut live = 0;
    let mut stats: BTreeMap<String, u64> = BTreeMap::new();
    for seed in 0..seeds {
        let (report, seed_stats) = run_seed(seed, games);
        for (key, n) in seed_stats {
            *stats.entry(key).or_insert(0) += n;
        }
        live += report.live_at_crash;
        recovered += report.recovered;
        checked += report.acked_committed_checked;
    }
    eprintln!("sim stats: {stats:?}");
    eprintln!(
        "sim: {seeds} seeds, {live} games live at a crash, {recovered} recovered, {checked} acked+committed moves verified"
    );
    assert!(
        recovered > 0 || seeds < 20,
        "no seed crashed with a live game: the harness checks nothing"
    );
}

#[test]
fn deterministic_simulation_200_seeds() {
    run_many(seeds_from_env(200), 8);
}

#[test]
fn one_seed() {
    if let Some(seed) = std::env::var("SIM_SEED").ok().and_then(|s| s.parse().ok()) {
        let (report, stats) = run_seed(seed, 8);
        eprintln!("{report:?} {stats:?}");
    }
}

#[test]
#[ignore = "long: 3000 seeds of 16 games"]
fn long_run() {
    run_many(seeds_from_env(3_000), 16);
}

#[test]
fn the_same_seed_replays_identically() {
    let (a, stats_a) = run_seed(7, 6);
    let (b, stats_b) = run_seed(7, 6);
    assert_eq!(stats_a, stats_b);
    assert_eq!(
        (a.live_at_crash, a.recovered, a.acked_committed_checked),
        (b.live_at_crash, b.recovered, b.acked_committed_checked)
    );
}

// ---- recovery during rotation ------------------------------------------------------------

/// The journal store as the rotation contract describes it: two tables, a writer appending to
/// the active one, `begin_rotation` (switch), `finish_rotation` (drop the older table), and
/// recovery reading the inactive then the active table.
#[derive(Default)]
struct Tables {
    tables: [Vec<JournalRec>; 2],
    active: usize,
}

impl Tables {
    fn commit(&mut self, fx: &Effects) {
        self.tables[self.active].extend(fx.journal.iter().cloned());
    }

    fn begin_rotation(&mut self) {
        self.active ^= 1;
    }

    fn finish_rotation(&mut self) {
        self.tables[self.active ^ 1].clear();
    }

    /// One `Recover` per live game found in the tables.
    fn recoveries(&self) -> Vec<RecoverIn> {
        #[derive(Default)]
        struct Log {
            header: Option<CreateRec>,
            snapshot: Option<SnapshotRec>,
            tail: Vec<MoveRec>,
            ended: bool,
        }
        let mut logs: BTreeMap<u64, Log> = BTreeMap::new();
        for rec in self.tables[self.active ^ 1]
            .iter()
            .chain(&self.tables[self.active])
        {
            match rec {
                JournalRec::Create(c) => {
                    logs.entry(c.game_id).or_default().header = Some(c.clone())
                }
                JournalRec::Snapshot(s) => {
                    let log = logs.entry(s.game_id()).or_default();
                    log.snapshot = Some(s.clone());
                    log.tail.clear();
                }
                JournalRec::Move(m) => logs.entry(m.game_id).or_default().tail.push(m.clone()),
                JournalRec::End(e) => logs.entry(e.game_id).or_default().ended = true,
            }
        }
        let player = |name: &str| PlayerInit {
            name: name.into(),
            rating: 1500,
            conn: None,
        };
        logs.into_values()
            .filter(|log| !log.ended)
            .filter_map(|log| {
                let snapshot = log.snapshot.or_else(|| {
                    let header = log.header?;
                    let start = ClockConfig::new(header.initial_cs, header.increment_cs).start_cs();
                    let start = u32::try_from(start).ok()?;
                    Some(SnapshotRec {
                        header,
                        moves: Vec::new(),
                        clk_cs: Vec::new(),
                        white_cs: start,
                        black_cs: start,
                        status: CStatus::Started,
                    })
                })?;
                Some(RecoverIn {
                    snapshot,
                    tail: log.tail,
                    white: player("w"),
                    black: player("b"),
                })
            })
            .collect()
    }
}

const PLAYED: [&str; 4] = ["e2e4", "e7e5", "g1f3", "b8c6"];

fn uci_move(conn: ConnRef, game: GameHandle, uci: &str, at: u64) -> Input {
    Input::Move(MoveIn {
        conn,
        game,
        mv: MoveSpec::Uci(UciBuf::new(uci).unwrap()),
        recv_cs: at,
        lag_claim_cs: None,
        server_rtt_cs: None,
        expected_v: None,
    })
}

/// A first process plays four plies in each of `games` games and crashes; the tables hold
/// everything it journaled.
fn first_process(games: u64) -> Tables {
    let mut tables = Tables::default();
    let mut core = ShardCore::new(ShardConfig::default());
    for id in 1..=games {
        let (w, b) = (
            ConnRef {
                idx: 2 * id as u32,
                generation: 1,
            },
            ConnRef {
                idx: 2 * id as u32 + 1,
                generation: 1,
            },
        );
        let player = |name: &str, conn| PlayerInit {
            name: name.into(),
            rating: 1500,
            conn: Some(conn),
        };
        let fx = core.step(
            0,
            Input::CreateGame(Box::new(CreateGame {
                header: CreateRec {
                    game_id: id,
                    white: 10 * id,
                    black: 10 * id + 1,
                    initial_cs: 18_000,
                    increment_cs: 0,
                    rated: false,
                    perf: 1,
                    start_ms: 0,
                    flags: 0,
                    source_id: 0,
                },
                white: player("w", w),
                black: player("b", b),
            })),
        );
        tables.commit(&fx);
        let handle = core.handle_of(id).unwrap();
        for (i, uci) in PLAYED.iter().enumerate() {
            let at = 10 + 10 * i as u64;
            let fx = core.step(
                at,
                uci_move(if i % 2 == 0 { w } else { b }, handle, uci, at),
            );
            tables.commit(&fx);
        }
    }
    tables
}

/// Everything in `tables` that recovery would find: game id to its moves.
fn recoverable(tables: &Tables) -> BTreeMap<u64, Vec<u16>> {
    let mut core = ShardCore::new(ShardConfig::default());
    let mut found = BTreeMap::new();
    for r in tables.recoveries() {
        let id = r.snapshot.game_id();
        let fx = core.step(0, Input::Recover(Box::new(r)));
        assert!(
            fx.notices
                .iter()
                .any(|n| matches!(n, Notice::Recovered { .. })),
            "game {id} does not recover"
        );
        let view = core.view(core.handle_of(id).unwrap()).unwrap();
        found.insert(id, view.game.moves().to_vec());
    }
    found
}

#[test]
fn recovered_games_survive_a_rotation_and_a_second_crash() {
    let expected: Vec<u16> = {
        let mut game = Game::new();
        PLAYED
            .iter()
            .map(|uci| {
                let packed = game
                    .legal_moves()
                    .into_iter()
                    .find(|&m| game::format_uci(m).is_ok_and(|text| text == *uci))
                    .unwrap();
                let by = game.turn();
                game.apply(Cmd::Move { by, packed }).unwrap();
                packed
            })
            .collect()
    };
    for announce in [false, true] {
        let mut tables = first_process(3);
        assert_eq!(
            recoverable(&tables).len(),
            3,
            "the first crash loses nothing"
        );

        // Second process: the driver recovers game by game and a rotation starts meanwhile.
        let mut core = ShardCore::new(ShardConfig::default());
        let plans = tables.recoveries();
        assert_eq!(plans.len(), 3);
        let mut plans = plans.into_iter();
        let mut recover = |core: &mut ShardCore, tables: &mut Tables| {
            let fx = core.step(5_000, Input::Recover(Box::new(plans.next().unwrap())));
            assert!(
                fx.notices
                    .iter()
                    .any(|n| matches!(n, Notice::Recovered { .. }))
            );
            tables.commit(&fx);
        };
        if announce {
            core.step(5_000, Input::ExpectRecoveries { count: 3 });
        }
        recover(&mut core, &mut tables);
        recover(&mut core, &mut tables);
        // The writer switches tables and the pass begins with only two of three games back.
        tables.begin_rotation();
        let fx = core.step(
            5_001,
            Input::Snapshot {
                limit: 100,
                begin: true,
            },
        );
        let progress = fx.snapshot.unwrap();
        tables.commit(&fx);
        if announce {
            // One recovery is outstanding: the pass does nothing and cannot wrap.
            assert!(progress.deferred && !progress.wrapped, "{progress:?}");
            assert!(fx.journal.is_empty());
            recover(&mut core, &mut tables);
            let fx = core.step(
                5_002,
                Input::Snapshot {
                    limit: 100,
                    begin: true,
                },
            );
            assert!(fx.snapshot.unwrap().wrapped);
            tables.commit(&fx);
        } else {
            // A driver that does not announce: the pass wraps over the two games, and the
            // third is recovered afterwards, into a slot the pass has already left behind.
            assert!(progress.wrapped && !progress.deferred);
            recover(&mut core, &mut tables);
        }
        // The pass is confirmed and the older table dropped ...
        tables.finish_rotation();
        // ... and the process crashes again. Every game must still be there, move for move.
        let found = recoverable(&tables);
        assert_eq!(
            found.keys().copied().collect::<Vec<_>>(),
            [1, 2, 3],
            "announce = {announce}: a recovered game was lost by the rotation"
        );
        for (id, moves) in &found {
            assert_eq!(moves, &expected, "announce = {announce}, game {id}");
        }
    }
}

// ---- rematch and the journal ----------------------------------------------------------

/// What the shard runner and the lobby task do around one shard core, with a journal whose
/// commit the test controls: notices go through the real `notice_handler`, a `GatedNotice` waits
/// for its mark, and the lobby's answers to rematch requests become `Input::CreateGame`.
struct RematchWorld {
    core: ShardCore,
    journal: Vec<JournalRec>,
    committed: usize,
    held: Vec<(usize, Notice)>,
    lobby: Lobby,
    live: Arc<LiveSet>,
    handler: arena_server::registry::NoticeHandler,
    rx: tokio::sync::mpsc::Receiver<LobbyMsg>,
    now_ms: u64,
}

impl RematchWorld {
    fn new() -> Self {
        let live = Arc::new(LiveSet::default());
        let stats = Arc::new(LobbyStats::default());
        let (tx, rx) = tokio::sync::mpsc::channel(64);
        let handler = notice_handler(
            Arc::clone(&live),
            tx,
            Arc::clone(&stats),
            Arc::new(|_| {}) as arena_server::registry::NoticeHandler,
        );
        let lobby = Lobby::new(
            LobbySection::default(),
            Arc::clone(&live),
            Arc::new(Mutex::new(GameIdGen::new(7))),
            stats,
        );
        Self {
            core: ShardCore::new(ShardConfig::default()),
            journal: Vec::new(),
            committed: 0,
            held: Vec::new(),
            lobby,
            live,
            handler,
            rx,
            now_ms: 0,
        }
    }

    fn cx(&self) -> Cx {
        Cx {
            now_ms: self.now_ms,
            unix_ms: 1_800_000_000_000 + self.now_ms,
            shedding: false,
        }
    }

    fn step(&mut self, cs: u64, input: Input) {
        let fx = self.core.step(cs, input);
        self.journal.extend(fx.journal.iter().cloned());
        for notice in &fx.notices {
            (self.handler)(notice.clone());
        }
        // The mark counts records since the core started, which is the journal's length here.
        for gated in fx.gated_notices {
            self.held
                .push((usize::try_from(gated.mark).unwrap(), gated.notice));
        }
        self.release();
    }

    /// Everything journaled so far becomes durable, and the runner passes the notices on.
    fn commit(&mut self) {
        self.committed = self.journal.len();
        self.release();
    }

    fn release(&mut self) {
        let (due, later): (Vec<_>, Vec<_>) = std::mem::take(&mut self.held)
            .into_iter()
            .partition(|(mark, _)| *mark <= self.committed);
        self.held = later;
        for (_, notice) in due {
            (self.handler)(notice);
        }
        while let Ok(msg) = self.rx.try_recv() {
            let LobbyMsg::GameEnded(done) = msg else {
                panic!("unexpected lobby message {msg:?}");
            };
            let cx = self.cx();
            self.lobby.game_ended(&cx, done);
        }
    }

    /// Games a restart would bring back: the committed prefix of the journal.
    fn recovered(&self) -> Vec<u64> {
        let tables = Tables {
            tables: [self.journal[..self.committed].to_vec(), Vec::new()],
            active: 0,
        };
        tables
            .recoveries()
            .iter()
            .map(|r| r.snapshot.game_id())
            .collect()
    }

    fn who(user: u64) -> Who {
        Who {
            conn: ConnRef {
                idx: user as u32,
                generation: 1,
            },
            user,
            name: format!("u{user}").into(),
            hint: 1500,
            origin: Origin::default(),
        }
    }

    /// 10 offers a rematch of game `game`, 11 accepts; the created game goes to the shard.
    fn rematch(&mut self, game: u64) -> Result<u64, ErrCode> {
        let cx = self.cx();
        let mut out = Vec::new();
        self.lobby
            .rematch_offer(&cx, &Self::who(10), game, &mut out)?;
        let peek = self.lobby.gate_rematch_accept(&cx, &Self::who(11), game)?;
        assert_eq!((peek.creator, peek.creator_hint), (10, 1500));
        let rated = Rated {
            rating: 1500,
            provisional: false,
        };
        self.lobby
            .rematch_accept(&cx, &Self::who(11), game, rated, rated, &mut out);
        let new = out
            .into_iter()
            .find_map(|o| match o {
                Out::Create(g) => Some(g),
                Out::Frame { .. } => None,
            })
            .expect("a rematch game");
        let id = new.header.game_id;
        let player = |p: Party| PlayerInit {
            name: p.name,
            rating: p.rating,
            conn: None,
        };
        self.step(
            4_000,
            Input::CreateGame(Box::new(CreateGame {
                header: new.header,
                white: player(new.white),
                black: player(new.black),
            })),
        );
        Ok(id)
    }
}

fn first_game_input() -> Input {
    let player = |name: &str| PlayerInit {
        name: name.into(),
        rating: 1500,
        conn: None,
    };
    Input::CreateGame(Box::new(CreateGame {
        header: CreateRec {
            game_id: 1,
            white: 10,
            black: 11,
            initial_cs: 18_000,
            increment_cs: 0,
            rated: false,
            perf: 3,
            start_ms: 0,
            flags: 0,
            source_id: 0,
        },
        white: player("w"),
        black: player("b"),
    }))
}

/// A rematch must never put its `Create` into the journal before the old game's `End`, or a
/// crash between the two would recover two live games for one pair of players.
#[test]
fn a_rematch_cannot_outrun_the_end_of_the_game_it_repeats() {
    // The End is journaled but not committed: the players are not free yet and nothing opens
    // the rematch.
    let mut w = RematchWorld::new();
    assert!(w.live.try_begin(1, 10, 11));
    w.step(0, first_game_input());
    w.commit();
    w.step(3_000, Input::Tick);
    assert!(matches!(w.journal.last(), Some(JournalRec::End(_))));
    assert_eq!(w.committed, w.journal.len() - 1, "the End is not durable");
    assert!(
        w.live.contains(10),
        "the players are free only once the End is durable"
    );
    assert_eq!(
        w.lobby.rematch_count(),
        0,
        "no slot before the End is durable"
    );
    assert_eq!(w.rematch(1).err(), Some(ErrCode::NoRematch));
    // The crash: the process restarts from the committed prefix. One live game for the pair,
    // the one that was ended, and no rematch.
    assert_eq!(w.recovered(), [1], "exactly the unfinished original");

    // The End becomes durable: the slot opens, and the rematch's `Create` comes after the
    // `End` in the journal. A crash right after it recovers the rematch only.
    w.commit();
    assert_eq!(w.lobby.rematch_count(), 1);
    assert!(w.recovered().is_empty());
    let id = w.rematch(1).expect("the rematch starts");
    let end_at = w
        .journal
        .iter()
        .position(|r| matches!(r, JournalRec::End(e) if e.game_id == 1))
        .unwrap();
    let create_at = w
        .journal
        .iter()
        .position(|r| matches!(r, JournalRec::Create(c) if c.game_id == id))
        .unwrap();
    assert!(end_at < create_at, "End {end_at} before Create {create_at}");
    w.commit();
    assert_eq!(w.recovered(), [id], "one live game for the pair");
    let Some(JournalRec::Create(c)) = w.journal.get(create_at) else {
        unreachable!()
    };
    assert_eq!((c.white, c.black), (11, 10), "the colours swapped");
    // The slot is used up: a second attempt is refused.
    assert_eq!(w.rematch(1).err(), Some(ErrCode::NoRematch));
}
