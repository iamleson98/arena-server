//! Counters and gauges of the journal driver and the store, in the same `visit` form as
//! [`crate::metrics::Metrics`]. Plain atomics; the driver is the only writer.

use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use arena_store::{CheckpointStats, CommitInfo};

/// Upper bounds (ms) of the commit latency histogram; the last bucket is `+Inf`.
const COMMIT_BOUNDS_MS: [u64; 9] = [1, 2, 5, 10, 25, 50, 100, 250, 1000];
const COMMIT_LABELS: [&str; 10] = [
    "1", "2", "5", "10", "25", "50", "100", "250", "1000", "+Inf",
];

pub struct StoreMetrics {
    /// Age of the oldest journal record that is not durable yet (gauge, ms): buffered, or in a
    /// batch that is being retried.
    pub journal_age_ms: AtomicU64,
    /// Records waiting in the shard buffers (gauge).
    pub pending_records: AtomicU64,
    pub batches_total: AtomicU64,
    pub records_total: AtomicU64,
    pub archived_total: AtomicU64,
    /// Ended games whose archive row already existed (a retried batch after an ambiguous
    /// commit).
    pub replayed_total: AtomicU64,
    pub rating_failures_total: AtomicU64,
    /// SQLITE_BUSY retries inside the writer.
    pub busy_retries_total: AtomicU64,
    /// Items set aside because they can never be stored (alert on any increase).
    pub quarantined_total: AtomicU64,
    /// Of those, ended games (never archived nor rated).
    pub quarantined_games_total: AtomicU64,
    /// Failed batch attempts (every retry counts).
    pub commit_failures_total: AtomicU64,
    pub reopens_total: AtomicU64,
    pub reopen_failures_total: AtomicU64,
    /// Failed attempts in a row (gauge, 0 when healthy).
    pub consecutive_failures: AtomicU64,
    /// 1 while the store has been failing for longer than the readiness grace.
    pub store_down: AtomicU64,
    /// 1 while new games are shed / while sockets of users without a live game are shed.
    pub shedding_games: AtomicU64,
    pub shedding_sockets: AtomicU64,
    commit_buckets: [AtomicU64; 10],
    commit_us_sum: AtomicU64,
    commit_count: AtomicU64,
    pub rotations_total: AtomicU64,
    /// Passes that failed (a snapshot could not be captured) or were restarted.
    pub rotation_failures_total: AtomicU64,
    /// Seconds the current rotation has been pending (gauge, 0 when idle). Alert above two
    /// rotation periods.
    pub rotation_pending_seconds: AtomicU64,
    /// How long the last `finish_rotation` blocked the writer (gauge, ms) and what it deleted.
    pub rotation_last_stall_ms: AtomicU64,
    pub rotation_last_rows: AtomicU64,
    /// Rotation attempts that failed in a row (gauge, 0 after a finished rotation). At the
    /// configured limit new games are shed.
    pub rotation_consecutive_failures: AtomicU64,
    pub backups_total: AtomicU64,
    pub backup_failures_total: AtomicU64,
    /// Unix seconds of the last successful backup (gauge, 0 before the first).
    pub backup_last_unix_s: AtomicU64,
    /// Bytes available to the service user on the database's filesystem (gauge, sampled every
    /// few seconds; 0 before the first sample).
    pub disk_free_bytes: AtomicU64,
    /// Watchdog periods in a row without a completed PASSIVE or TRUNCATE checkpoint (gauge).
    pub checkpoint_stalled_periods: AtomicU64,
    /// Games rebuilt from the journal at start / archived by the repair of `needs_archive`.
    pub start_recovered_games: AtomicU64,
    pub start_repaired_games: AtomicU64,
    /// Stored bans loaded at start beyond `auth.revocation_cap` (gauge; alert above 0: new bans
    /// are refused until it is back to 0, D-63).
    pub start_bans_over_cap: AtomicU64,
    /// Ban changes in force in memory that the driver has not stored yet and keeps retrying
    /// (gauge; alert above 0: a restart would undo them, D-63).
    pub bans_unstored: AtomicU64,
    checkpoint: Arc<CheckpointStats>,
}

impl StoreMetrics {
    pub fn new(checkpoint: Arc<CheckpointStats>) -> Arc<Self> {
        Arc::new(Self {
            journal_age_ms: AtomicU64::new(0),
            pending_records: AtomicU64::new(0),
            batches_total: AtomicU64::new(0),
            records_total: AtomicU64::new(0),
            archived_total: AtomicU64::new(0),
            replayed_total: AtomicU64::new(0),
            rating_failures_total: AtomicU64::new(0),
            busy_retries_total: AtomicU64::new(0),
            quarantined_total: AtomicU64::new(0),
            quarantined_games_total: AtomicU64::new(0),
            commit_failures_total: AtomicU64::new(0),
            reopens_total: AtomicU64::new(0),
            reopen_failures_total: AtomicU64::new(0),
            consecutive_failures: AtomicU64::new(0),
            store_down: AtomicU64::new(0),
            shedding_games: AtomicU64::new(0),
            shedding_sockets: AtomicU64::new(0),
            commit_buckets: std::array::from_fn(|_| AtomicU64::new(0)),
            commit_us_sum: AtomicU64::new(0),
            commit_count: AtomicU64::new(0),
            rotations_total: AtomicU64::new(0),
            rotation_failures_total: AtomicU64::new(0),
            rotation_pending_seconds: AtomicU64::new(0),
            rotation_last_stall_ms: AtomicU64::new(0),
            rotation_last_rows: AtomicU64::new(0),
            rotation_consecutive_failures: AtomicU64::new(0),
            backups_total: AtomicU64::new(0),
            backup_failures_total: AtomicU64::new(0),
            backup_last_unix_s: AtomicU64::new(0),
            disk_free_bytes: AtomicU64::new(0),
            checkpoint_stalled_periods: AtomicU64::new(0),
            start_recovered_games: AtomicU64::new(0),
            start_repaired_games: AtomicU64::new(0),
            start_bans_over_cap: AtomicU64::new(0),
            bans_unstored: AtomicU64::new(0),
            checkpoint,
        })
    }

    /// Books a committed batch.
    pub fn committed(&self, info: &CommitInfo) {
        let add = |c: &AtomicU64, n: u64| c.fetch_add(n, Ordering::Relaxed);
        add(&self.batches_total, 1);
        add(&self.records_total, info.records as u64);
        add(&self.archived_total, info.archived as u64);
        add(&self.replayed_total, info.replayed as u64);
        add(&self.rating_failures_total, info.rating_failures as u64);
        add(&self.busy_retries_total, u64::from(info.retries));
        add(&self.quarantined_total, info.quarantined.len() as u64);
        add(
            &self.quarantined_games_total,
            info.quarantined.iter().filter(|q| q.ended).count() as u64,
        );
        self.observe_commit(info.latency);
    }

    fn observe_commit(&self, latency: Duration) {
        let ms = u64::try_from(latency.as_millis()).unwrap_or(u64::MAX);
        let slot = COMMIT_BOUNDS_MS
            .iter()
            .position(|bound| ms <= *bound)
            .unwrap_or(COMMIT_BOUNDS_MS.len());
        self.commit_buckets[slot].fetch_add(1, Ordering::Relaxed);
        self.commit_us_sum.fetch_add(
            u64::try_from(latency.as_micros()).unwrap_or(u64::MAX),
            Ordering::Relaxed,
        );
        self.commit_count.fetch_add(1, Ordering::Relaxed);
    }

    /// Every series with its current value (`_total` are counters, the rest gauges; the
    /// `*_bucket`, `*_sum` and `*_count` series form one histogram).
    pub fn visit(
        &self,
        mut f: impl FnMut(&'static str, Option<(&'static str, &'static str)>, u64),
    ) {
        let get = |c: &AtomicU64| c.load(Ordering::Relaxed);
        let series: &[(&'static str, &AtomicU64)] = &[
            ("arena_store_journal_age_ms", &self.journal_age_ms),
            ("arena_store_pending_records", &self.pending_records),
            ("arena_store_batches_total", &self.batches_total),
            ("arena_store_records_total", &self.records_total),
            ("arena_store_archived_total", &self.archived_total),
            ("arena_store_replayed_total", &self.replayed_total),
            (
                "arena_store_rating_failures_total",
                &self.rating_failures_total,
            ),
            ("arena_store_busy_retries_total", &self.busy_retries_total),
            ("arena_store_quarantined_total", &self.quarantined_total),
            (
                "arena_store_quarantined_games_total",
                &self.quarantined_games_total,
            ),
            (
                "arena_store_commit_failures_total",
                &self.commit_failures_total,
            ),
            ("arena_store_reopens_total", &self.reopens_total),
            (
                "arena_store_reopen_failures_total",
                &self.reopen_failures_total,
            ),
            (
                "arena_store_consecutive_failures",
                &self.consecutive_failures,
            ),
            ("arena_store_down", &self.store_down),
            ("arena_store_shedding_games", &self.shedding_games),
            ("arena_store_shedding_sockets", &self.shedding_sockets),
            ("arena_rotations_total", &self.rotations_total),
            (
                "arena_rotation_failures_total",
                &self.rotation_failures_total,
            ),
            (
                "arena_rotation_pending_seconds",
                &self.rotation_pending_seconds,
            ),
            ("arena_rotation_last_stall_ms", &self.rotation_last_stall_ms),
            ("arena_rotation_last_rows", &self.rotation_last_rows),
            (
                "arena_rotation_consecutive_failures",
                &self.rotation_consecutive_failures,
            ),
            ("arena_backups_total", &self.backups_total),
            ("arena_backup_failures_total", &self.backup_failures_total),
            ("arena_backup_last_unix_s", &self.backup_last_unix_s),
            ("arena_disk_free_bytes", &self.disk_free_bytes),
            (
                "arena_checkpoint_stalled_periods",
                &self.checkpoint_stalled_periods,
            ),
            ("arena_start_recovered_games", &self.start_recovered_games),
            ("arena_start_repaired_games", &self.start_repaired_games),
            ("arena_start_bans_over_cap", &self.start_bans_over_cap),
            ("arena_bans_unstored", &self.bans_unstored),
            ("arena_store_commit_us_total", &self.commit_us_sum),
        ];
        for &(name, counter) in series {
            f(name, None, get(counter));
        }
        let mut cumulative = 0;
        for (bucket, label) in self.commit_buckets.iter().zip(COMMIT_LABELS) {
            cumulative += get(bucket);
            f(
                "arena_store_commit_ms_bucket",
                Some(("le", label)),
                cumulative,
            );
        }
        f("arena_store_commit_ms_count", None, get(&self.commit_count));
        let c = &self.checkpoint;
        f("arena_wal_bytes", None, c.wal_bytes());
        f("arena_wal_peak_bytes", None, c.peak_wal_bytes());
        f(
            "arena_checkpoints_total",
            Some(("kind", "passive")),
            c.passive(),
        );
        f(
            "arena_checkpoints_total",
            Some(("kind", "truncate")),
            c.truncate(),
        );
        f("arena_checkpoint_busy_total", None, c.busy());
        f("arena_checkpoint_failures_total", None, c.failures());
        f("arena_checkpoint_deferred_total", None, c.deferred());
    }
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use arena_store::{CheckpointStats, CommitInfo, QuarantineReason, Quarantined};

    use super::*;

    #[test]
    fn a_batch_updates_counters_and_the_cumulative_histogram() {
        let m = StoreMetrics::new(Arc::new(CheckpointStats::default()));
        m.committed(&CommitInfo {
            latency: Duration::from_millis(3),
            records: 10,
            archived: 1,
            retries: 2,
            quarantined: vec![Quarantined {
                game_id: 7,
                reason: QuarantineReason::OutOfRange("user"),
                ended: true,
            }],
            ..CommitInfo::default()
        });
        m.committed(&CommitInfo {
            latency: Duration::from_secs(5),
            ..CommitInfo::default()
        });
        let mut seen = Vec::new();
        m.visit(|name, label, value| seen.push((name, label, value)));
        let value = |name: &str, label: Option<(&str, &str)>| {
            seen.iter()
                .find(|(n, l, _)| *n == name && *l == label)
                .map(|(_, _, v)| *v)
        };
        assert_eq!(value("arena_store_records_total", None), Some(10));
        assert_eq!(value("arena_store_busy_retries_total", None), Some(2));
        assert_eq!(value("arena_store_quarantined_games_total", None), Some(1));
        assert_eq!(
            value("arena_store_commit_ms_bucket", Some(("le", "2"))),
            Some(0)
        );
        assert_eq!(
            value("arena_store_commit_ms_bucket", Some(("le", "5"))),
            Some(1)
        );
        assert_eq!(
            value("arena_store_commit_ms_bucket", Some(("le", "1000"))),
            Some(1)
        );
        assert_eq!(
            value("arena_store_commit_ms_bucket", Some(("le", "+Inf"))),
            Some(2)
        );
        assert_eq!(value("arena_store_commit_ms_count", None), Some(2));
        let unique: std::collections::HashSet<_> = seen.iter().map(|(n, l, _)| (*n, *l)).collect();
        assert_eq!(unique.len(), seen.len(), "no duplicate series");
    }
}
