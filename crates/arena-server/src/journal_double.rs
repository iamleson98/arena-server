//! **TEST DOUBLE.** A journal consumer that commits at once and persists nothing.
//!
//! The shards append journal records to their swap buffers and release gated frames (`start`,
//! `end`) only when the writer reports them committed. The production consumer is the SQLite
//! journal driver (`crate::driver`); this double stands in for it in tests and in development:
//! it takes every shard's buffer every few milliseconds and publishes the mark as committed, so
//! frames flow. A crash loses every game, and rating updates in `Ended` are discarded. The
//! binary uses it **only** with `--dev-memory-journal` (or `dev.memory_journal = true`) and
//! then logs an error saying so; it is never a fallback.

use std::sync::Arc;
use std::time::Duration;

use tokio::sync::watch;
use tokio::task::JoinHandle;
use tokio::time::{MissedTickBehavior, interval};

use crate::shard::Shared;

/// Takes and commits the pending journal records of every shard once. Returns how many
/// records it committed.
pub fn commit_all(shards: &[Arc<Shared>]) -> usize {
    shards
        .iter()
        .map(|shared| {
            let batch = shared.journal.take();
            let records = batch.records.len();
            if records > 0 {
                shared.journal.commit(batch.mark);
            }
            records
        })
        .sum()
}

/// A running commit-immediately double; [`CommitDouble::stop`] commits a last time and ends it.
pub struct CommitDouble {
    stop: watch::Sender<bool>,
    task: JoinHandle<()>,
}

impl CommitDouble {
    pub fn spawn(shards: Vec<Arc<Shared>>, every: Duration) -> Self {
        let (stop, mut stopped) = watch::channel(false);
        let task = tokio::spawn(async move {
            let mut tick = interval(every);
            tick.set_missed_tick_behavior(MissedTickBehavior::Delay);
            loop {
                tokio::select! {
                    _ = tick.tick() => {
                        commit_all(&shards);
                    }
                    _ = stopped.wait_for(|s| *s) => {
                        commit_all(&shards);
                        return;
                    }
                }
            }
        });
        Self { stop, task }
    }

    pub async fn stop(self) {
        let _ = self.stop.send(true);
        let _ = self.task.await;
    }
}

#[cfg(test)]
mod tests {
    use arena_core::codec::{CreateRec, JournalRec};

    use super::*;

    fn rec() -> JournalRec {
        JournalRec::Create(CreateRec {
            game_id: 1,
            white: 1,
            black: 2,
            initial_cs: 100,
            increment_cs: 0,
            rated: false,
            perf: 0,
            start_ms: 0,
            flags: 0,
            source_id: 0,
        })
    }

    #[test]
    fn commit_all_publishes_every_taken_mark() {
        let shards = vec![Shared::new(), Shared::new()];
        shards[0]
            .journal
            .append(&mut vec![rec(), rec()], &mut Vec::new());
        assert_eq!(commit_all(&shards), 2);
        assert_eq!(shards[0].journal.committed(), 2);
        assert_eq!(shards[1].journal.committed(), 0);
        assert_eq!(commit_all(&shards), 0);
    }

    #[tokio::test]
    async fn the_task_commits_and_stop_flushes() {
        let shards = vec![Shared::new()];
        let double = CommitDouble::spawn(shards.clone(), Duration::from_millis(5));
        shards[0].journal.append(&mut vec![rec()], &mut Vec::new());
        tokio::time::timeout(Duration::from_secs(2), async {
            while shards[0].journal.committed() < 1 {
                tokio::time::sleep(Duration::from_millis(2)).await;
            }
        })
        .await
        .unwrap();
        shards[0].journal.append(&mut vec![rec()], &mut Vec::new());
        double.stop().await;
        assert_eq!(shards[0].journal.committed(), 2);
    }
}
