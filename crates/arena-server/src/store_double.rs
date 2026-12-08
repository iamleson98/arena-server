//! **TEST DOUBLE** of the store for the driver and rotation tests: a [`JournalStore`] that can be
//! told to fail, hang, refuse one game's items as poison, and that records what it was asked.
//! A committed rated game reports an applied rating (+8 for white, -8 for black) as the real
//! writer would.

use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;

use arena_core::codec::JournalRec;
use arena_store::{
    BanOp, CommitInfo, EndedGame, RatedGame, RatedResult, RatedSide, RotationBegun,
    RotationFinished, StoreError,
};

use crate::driver::JournalStore;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Mode {
    Ok,
    /// A retriable error (`StoreError::Busy`).
    Busy,
    /// A fatal error (`StoreError::Corrupt`).
    Fatal,
    /// The call never returns.
    Hang,
}

#[derive(Default)]
pub struct Inner {
    write: Mutex<Option<Mode>>,
    begin: Mutex<Option<Mode>>,
    finish: Mutex<Option<Mode>>,
    poison_game: Mutex<Option<u64>>,
    /// `(records, ended)` of every write call that came back `Ok`.
    pub batches: Mutex<Vec<(usize, usize)>>,
    /// Every write call, successful or not.
    pub write_calls: AtomicU32,
    pub begins: AtomicU32,
    pub finishes: AtomicU32,
    pub reopens: AtomicU32,
    pub pending: Mutex<bool>,
    /// Ban writes that came back `Ok` (they follow the `writes` mode), one entry per call.
    pub bans: Mutex<Vec<Vec<BanOp>>>,
}

/// The handle a test keeps; clones share the script.
#[derive(Clone, Default)]
pub struct Script(pub Arc<Inner>);

fn get(m: &Mutex<Option<Mode>>) -> Mode {
    m.lock()
        .unwrap_or_else(PoisonError::into_inner)
        .unwrap_or(Mode::Ok)
}

impl Script {
    pub fn writes(&self, mode: Mode) {
        *self.0.write.lock().unwrap() = Some(mode);
    }

    pub fn begin(&self, mode: Mode) {
        *self.0.begin.lock().unwrap() = Some(mode);
    }

    pub fn finish(&self, mode: Mode) {
        *self.0.finish.lock().unwrap() = Some(mode);
    }

    /// Any batch containing an item of `game` is refused as poison; single items are accepted
    /// except the game's own.
    pub fn poison(&self, game: u64) {
        *self.0.poison_game.lock().unwrap() = Some(game);
    }

    pub fn batches(&self) -> Vec<(usize, usize)> {
        self.0.batches.lock().unwrap().clone()
    }

    pub fn store(&self, rotation_pending: bool) -> Double {
        *self.0.pending.lock().unwrap() = rotation_pending;
        Double(Arc::clone(&self.0))
    }
}

pub struct Double(Arc<Inner>);

async fn outcome<T>(mode: Mode, ok: impl FnOnce() -> T) -> Result<T, StoreError> {
    match mode {
        Mode::Ok => Ok(ok()),
        Mode::Busy => Err(StoreError::Busy { retries: 1 }),
        Mode::Fatal => Err(StoreError::Corrupt("double")),
        Mode::Hang => std::future::pending().await,
    }
}

fn rated(e: &EndedGame) -> Option<RatedGame> {
    let side = |delta: i16| RatedSide {
        before: 1500,
        after: 1500 + delta,
        rd: 200,
        delta,
    };
    e.header.rated.then(|| RatedGame {
        game_id: e.header.game_id,
        perf: e.header.perf,
        users: [e.header.white, e.header.black],
        result: RatedResult::Applied([side(8), side(-8)]),
    })
}

impl JournalStore for Double {
    async fn write_batch(
        &mut self,
        records: &[JournalRec],
        ended: &[EndedGame],
    ) -> Result<CommitInfo, StoreError> {
        self.0.write_calls.fetch_add(1, Ordering::SeqCst);
        let poison = *self
            .0
            .poison_game
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        if let Some(game) = poison {
            let bad = records.iter().any(|r| r.game_id() == game)
                || ended.iter().any(|e| e.header.game_id == game);
            if bad {
                return Err(StoreError::OutOfRange("user"));
            }
        }
        let info = outcome(get(&self.0.write), || CommitInfo {
            latency: Duration::from_micros(10),
            records: records.len(),
            archived: ended.len(),
            ratings: ended.iter().filter_map(rated).collect(),
            ..CommitInfo::default()
        })
        .await?;
        self.0
            .batches
            .lock()
            .unwrap()
            .push((records.len(), ended.len()));
        Ok(info)
    }

    async fn reopen(&mut self) -> Result<(), StoreError> {
        self.0.reopens.fetch_add(1, Ordering::SeqCst);
        Ok(())
    }

    async fn begin_rotation(&mut self) -> Result<RotationBegun, StoreError> {
        self.0.begins.fetch_add(1, Ordering::SeqCst);
        let begun = outcome(get(&self.0.begin), || RotationBegun {
            table: 1,
            restarted: false,
        })
        .await?;
        *self.0.pending.lock().unwrap() = true;
        Ok(begun)
    }

    async fn finish_rotation(&mut self) -> Result<RotationFinished, StoreError> {
        self.0.finishes.fetch_add(1, Ordering::SeqCst);
        let done = outcome(get(&self.0.finish), || RotationFinished {
            table: 0,
            rows_deleted: 7,
            duration: Duration::from_millis(1),
        })
        .await?;
        *self.0.pending.lock().unwrap() = false;
        Ok(done)
    }

    fn rotation_pending(&self) -> bool {
        *self
            .0
            .pending
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
    }

    async fn write_bans(&mut self, ops: &[BanOp]) -> Result<(), StoreError> {
        outcome(get(&self.0.write), || ()).await?;
        self.0.bans.lock().unwrap().push(ops.to_vec());
        Ok(())
    }
}
