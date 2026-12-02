//! Simulated shards: live games, their moves, snapshots and game ends.

use std::{
    thread,
    time::{Duration, Instant},
};

use cpu_time::ThreadTime;

use crate::{
    args::{Config, LayoutKind},
    shard::{EndInfo, Kind, Rec, SHARDS, Shared},
};

pub const USERS: i64 = 100_000;
pub const PERFS: i64 = 3;
const MOVE_PAYLOAD: usize = 12;
const HEADER_PAYLOAD: usize = 64;
const END_PAYLOAD: usize = 16;
const SNAPSHOT_BASE: usize = 64;
/// Game length in plies is uniform on 20..=120: mean 70, which fixes the game-end rate.
const MIN_PLIES: u64 = 20;
const PLY_SPREAD: u64 = 101;
const TICK: Duration = Duration::from_millis(1);

/// splitmix64: small, fast, deterministic.
pub struct Rng(u64);

impl Rng {
    pub fn new(seed: u64) -> Self {
        Self(seed)
    }

    pub fn next(&mut self) -> u64 {
        self.0 = self.0.wrapping_add(0x9e37_79b9_7f4a_7c15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
        z ^ (z >> 31)
    }

    pub fn below(&mut self, n: u64) -> u64 {
        self.next() % n
    }

    fn bytes(&mut self, len: usize) -> Box<[u8]> {
        let mut out = Vec::with_capacity(len + 8);
        while out.len() < len {
            out.extend_from_slice(&self.next().to_le_bytes());
        }
        out.truncate(len);
        out.into_boxed_slice()
    }
}

/// Game ids: layout A uses the time-ordered scheme of ARCHITECTURE §6, layout B random 62-bit ids.
pub struct IdGen {
    layout: LayoutKind,
    counter: u64,
}

impl IdGen {
    pub fn new(layout: LayoutKind) -> Self {
        Self { layout, counter: 0 }
    }

    fn next(&mut self, secs: u64, rng: &mut Rng) -> i64 {
        self.counter += 1;
        match self.layout {
            LayoutKind::Rotating => ((secs << 17) | ((self.counter * 40_503) & 0x1_ffff)) as i64,
            LayoutKind::LiveMove => (rng.next() >> 2) as i64,
        }
    }
}

pub struct Game {
    pub id: i64,
    pub ply: u32,
    pub target: u32,
    pub white: i64,
    pub black: i64,
}

impl Game {
    fn new(ids: &mut IdGen, secs: u64, rng: &mut Rng) -> Self {
        let white = rng.below(USERS as u64) as i64;
        Self {
            id: ids.next(secs, rng),
            ply: 0,
            target: (MIN_PLIES + rng.below(PLY_SPREAD)) as u32,
            white,
            black: (white + 1 + rng.below(USERS as u64 - 1) as i64) % USERS,
        }
    }
}

/// The live games at the start of a run, each at a random point of its life (steady state).
pub fn initial_games(cfg: &Config, ids: &mut IdGen, rng: &mut Rng) -> Vec<Game> {
    (0..cfg.games)
        .map(|_| {
            let mut game = Game::new(ids, 0, rng);
            game.ply = rng.below(u64::from(game.target)) as u32;
            game
        })
        .collect()
}

pub struct ProducerReport {
    pub moves: u64,
    pub creates: u64,
    pub snapshots: u64,
    pub ends: u64,
    pub cpu: Duration,
}

impl ProducerReport {
    pub fn records(&self) -> u64 {
        self.moves + self.creates + self.snapshots + self.ends
    }
}

/// Open-loop generator: one loop iteration per millisecond, like a shard loop, appending the
/// records of that iteration to the swap buffers.
pub struct Producer<'a> {
    cfg: &'a Config,
    shared: &'a Shared,
    games: Vec<Game>,
    ids: IdGen,
    rng: Rng,
    start_unix_ms: i64,
    report: ProducerReport,
    local: Vec<Vec<Rec>>,
}

impl<'a> Producer<'a> {
    pub fn new(
        cfg: &'a Config,
        shared: &'a Shared,
        games: Vec<Game>,
        ids: IdGen,
        rng: Rng,
        start_unix_ms: i64,
    ) -> Self {
        Self {
            cfg,
            shared,
            games,
            ids,
            rng,
            start_unix_ms,
            report: ProducerReport {
                moves: 0,
                creates: 0,
                snapshots: 0,
                ends: 0,
                cpu: Duration::ZERO,
            },
            local: (0..SHARDS).map(|_| Vec::new()).collect(),
        }
    }

    pub fn run(mut self, t0: Instant) -> ProducerReport {
        thread::sleep(t0.saturating_duration_since(Instant::now()));
        let cpu_start = ThreadTime::now();
        let t_end = t0 + Duration::from_secs(self.cfg.run_secs());
        loop {
            let now = Instant::now();
            if now >= t_end {
                break;
            }
            self.tick(t0, now);
            thread::sleep(TICK);
        }
        self.report.cpu = cpu_start.elapsed();
        self.report
    }

    fn tick(&mut self, t0: Instant, now: Instant) {
        let elapsed = now - t0;
        let secs = elapsed.as_secs_f64();
        let epoch = (secs / self.cfg.epoch_secs as f64) as u32;
        let due_moves = (self.cfg.rate as f64 * secs) as u64;
        while self.report.moves < due_moves {
            self.play_move(now, epoch, elapsed);
        }
        if self.cfg.layout == LayoutKind::Rotating {
            let n = self.games.len() as u64;
            let due_snapshots = (n as f64 * secs / self.cfg.epoch_secs as f64) as u64;
            while self.report.snapshots < due_snapshots {
                let k = self.report.snapshots;
                self.snapshot((k % n) as usize, (k / n) as u32, now);
            }
        }
        for (shard, recs) in self.local.iter_mut().enumerate() {
            if !recs.is_empty() {
                self.shared.push(shard, recs);
            }
        }
    }

    fn play_move(&mut self, now: Instant, epoch: u32, elapsed: Duration) {
        let slot = self.rng.below(self.games.len() as u64) as usize;
        let game = &mut self.games[slot];
        game.ply += 1;
        let (id, ply, finished) = (game.id, game.ply, game.ply >= game.target);
        let payload = self.rng.bytes(MOVE_PAYLOAD);
        self.report.moves += 1;
        self.local[slot % SHARDS].push(Rec {
            game_id: id,
            kind: Kind::Move,
            ply,
            payload,
            born: now,
            epoch,
            end: None,
        });
        if finished {
            self.finish_game(slot, now, epoch, elapsed);
        }
    }

    fn finish_game(&mut self, slot: usize, now: Instant, epoch: u32, elapsed: Duration) {
        let old = &self.games[slot];
        let end = EndInfo {
            white: old.white,
            black: old.black,
            plies: old.ply,
            ended_ms: self.start_unix_ms + elapsed.as_millis() as i64,
        };
        let (old_id, old_ply) = (old.id, old.ply);
        let payload = self.rng.bytes(END_PAYLOAD);
        self.local[slot % SHARDS].push(Rec {
            game_id: old_id,
            kind: Kind::End,
            ply: old_ply,
            payload,
            born: now,
            epoch,
            end: Some(end),
        });
        self.report.ends += 1;

        let fresh = Game::new(&mut self.ids, elapsed.as_secs(), &mut self.rng);
        let payload = self.rng.bytes(HEADER_PAYLOAD);
        self.local[slot % SHARDS].push(Rec {
            game_id: fresh.id,
            kind: Kind::Create,
            ply: 0,
            payload,
            born: now,
            epoch,
            end: None,
        });
        self.report.creates += 1;
        self.games[slot] = fresh;
    }

    fn snapshot(&mut self, slot: usize, epoch: u32, now: Instant) {
        let game = &self.games[slot];
        let (id, ply) = (game.id, game.ply);
        let payload = self.rng.bytes(SNAPSHOT_BASE + 2 * ply as usize);
        self.report.snapshots += 1;
        self.local[slot % SHARDS].push(Rec {
            game_id: id,
            kind: Kind::Snapshot,
            ply,
            payload,
            born: now,
            epoch,
            end: None,
        });
    }
}
