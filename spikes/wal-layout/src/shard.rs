//! Journal records and the shard swap buffers the writer drains.

use std::{
    sync::{
        Condvar, Mutex,
        atomic::{AtomicBool, AtomicI64, Ordering},
    },
    time::{Duration, Instant},
};

pub const SHARDS: usize = 32;
/// The writer drains when this many records are waiting...
pub const DRAIN_RECORDS: i64 = 2048;
/// ...or when this much time has passed since the previous drain.
pub const DRAIN_INTERVAL: Duration = Duration::from_millis(10);

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Kind {
    Create = 0,
    Move = 1,
    Snapshot = 2,
    End = 3,
}

/// What the archive transaction needs about a finished game.
pub struct EndInfo {
    pub white: i64,
    pub black: i64,
    pub plies: u32,
    pub ended_ms: i64,
}

pub struct Rec {
    pub game_id: i64,
    pub kind: Kind,
    pub ply: u32,
    pub payload: Box<[u8]>,
    /// When the shard produced the record: `journal_age` is measured from here.
    pub born: Instant,
    /// Rotation epoch the record belongs to (layout A).
    pub epoch: u32,
    pub end: Option<EndInfo>,
}

/// The shards one writer drains, plus the trigger that wakes it.
pub struct Lane {
    shards: Vec<Mutex<Vec<Rec>>>,
    pending: AtomicI64,
    gate: Mutex<()>,
    wake: Condvar,
}

impl Lane {
    fn new(shards: usize) -> Self {
        Self {
            shards: (0..shards).map(|_| Mutex::new(Vec::new())).collect(),
            pending: AtomicI64::new(0),
            gate: Mutex::new(()),
            wake: Condvar::new(),
        }
    }

    /// Append one loop iteration's records of one shard (the swap-buffer append).
    pub fn push(&self, local_shard: usize, recs: &mut Vec<Rec>) {
        let after = self.pending.fetch_add(recs.len() as i64, Ordering::AcqRel) + recs.len() as i64;
        self.shards[local_shard]
            .lock()
            .expect("shard buffer")
            .append(recs);
        if after >= DRAIN_RECORDS {
            self.notify();
        }
    }

    fn notify(&self) {
        drop(self.gate.lock().expect("lane gate"));
        self.wake.notify_one();
    }

    /// Block until 2048 records wait, `DRAIN_INTERVAL` has passed since `since`, or the run stops.
    pub fn wait_for_work(&self, since: Instant, stop: &AtomicBool) {
        let deadline = since + DRAIN_INTERVAL;
        let mut gate = self.gate.lock().expect("lane gate");
        while self.pending.load(Ordering::Acquire) < DRAIN_RECORDS && !stop.load(Ordering::Acquire)
        {
            let now = Instant::now();
            if now >= deadline {
                break;
            }
            gate = self
                .wake
                .wait_timeout(gate, deadline - now)
                .expect("lane gate")
                .0;
        }
    }

    /// Move every waiting record into `out`.
    pub fn drain(&self, out: &mut Vec<Rec>) {
        for shard in &self.shards {
            out.append(&mut shard.lock().expect("shard buffer"));
        }
        self.pending.fetch_sub(out.len() as i64, Ordering::AcqRel);
    }

    pub fn is_empty(&self) -> bool {
        self.pending.load(Ordering::Acquire) <= 0
    }
}

pub struct Shared {
    lanes: Vec<Lane>,
    pub stop: AtomicBool,
}

impl Shared {
    pub fn new(writers: usize) -> Self {
        Self {
            lanes: (0..writers).map(|_| Lane::new(SHARDS / writers)).collect(),
            stop: AtomicBool::new(false),
        }
    }

    pub fn lane(&self, writer: usize) -> &Lane {
        &self.lanes[writer]
    }

    /// Shard `s` belongs to writer `s % writers`, so a game always reaches the same writer.
    pub fn push(&self, shard: usize, recs: &mut Vec<Rec>) {
        let writers = self.lanes.len();
        self.lanes[shard % writers].push(shard / writers, recs);
    }

    pub fn stop(&self) {
        self.stop.store(true, Ordering::Release);
        for lane in &self.lanes {
            lane.notify();
        }
    }
}
