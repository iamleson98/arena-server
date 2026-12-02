//! The journal rotation driver: one pass of `Input::Snapshot` steps over every shard, confirmed
//! shard by shard, then `finish_rotation` (the writer empties the old table).
//!
//! It runs inside the driver task (the writer is its only user) and never blocks: the shard
//! queues are written with `try_send` and the shards' progress is read from `Shared`.
//!
//! A pass is confirmed when **every** shard reports `rotation_confirmed()` for a pass it began
//! after this attempt's `begin_rotation` (its pass number is above the one it had when we sent
//! the begin), so a pass left over from before the table flip can never be taken for this
//! one. A shard that cannot capture a snapshot fails the pass; the attempt is restarted with
//! another `begin` (the writer does not flip again while `rotating`). A shard that answers
//! `deferred` (recoveries pending) gets the begin again.
//!
//! # Failures
//!
//! A rotation that fails is not a failing writer. A store error of the rotation itself
//! (`begin_rotation`, `finish_rotation`), a failed pass, and a journal record that could never be
//! stored while a pass was running (`unstorable_record`: the pass may have lost a live game's
//! snapshot, so confirming it would drop the only copy) all count in one consecutive-failure
//! counter, retried with their own back-off (1 s doubling to 10 s) and **never** turn the global
//! shedding flags on. `arena_rotation_pending_seconds` is the alarm (a log line each period once
//! it is above two periods). After `escalate_after` failures in a row ([`Rotation::escalated`])
//! the driver sheds new games and logs an error; a finished rotation resets everything. A store
//! error that is not retriable is returned to the driver (fatal).

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use arena_store::{ErrorClass, StoreError};
use tokio::sync::mpsc;

use crate::driver::JournalStore;
use crate::shard::{Input, Shared};
use crate::store_metrics::StoreMetrics;

/// A shard as the driver sees it.
#[derive(Clone)]
pub struct ShardLink {
    pub tx: mpsc::Sender<Input>,
    pub shared: Arc<Shared>,
}

/// First wait after a failed attempt; it doubles per failure in a row.
const RETRY_DELAY: Duration = Duration::from_secs(1);
/// Longest wait between failed attempts.
const MAX_RETRY_DELAY: Duration = Duration::from_secs(10);
/// Fewest games a step snapshots per shard.
const MIN_STEP: u64 = 16;

/// What the rotation is told at construction.
#[derive(Debug, Clone, Copy)]
pub struct RotationParams {
    pub period: Duration,
    /// A pass spreads its snapshots over about this long.
    pub spread: Duration,
    /// Pause between snapshot steps of a pass.
    pub step: Duration,
    /// Failures in a row after which [`Rotation::escalated`] is true.
    pub escalate_after: u32,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Phase {
    NeedBegin,
    BeginSent,
    Done,
}

struct ShardPass {
    phase: Phase,
    /// The shard's pass number when the begin was sent.
    before: u64,
}

enum State {
    Idle,
    Retry {
        at: Instant,
    },
    Running {
        shards: Vec<ShardPass>,
        next_step: Instant,
    },
}

pub struct Rotation {
    enabled: Arc<AtomicBool>,
    period: Duration,
    steps_per_pass: u64,
    step: Duration,
    escalate_after: u32,
    state: State,
    /// When the last rotation finished; `None` means one is due at once (a rotation left
    /// pending by a crash: both tables hold records).
    last_finished: Option<Instant>,
    pending_since: Option<Instant>,
    last_alarm: Option<Instant>,
    /// Failed attempts since the last finished rotation.
    failures: u32,
    /// No attempt before this instant (back-off after a store error).
    hold_until: Option<Instant>,
}

/// Wait after the `failures`-th failure in a row.
fn retry_delay(failures: u32) -> Duration {
    RETRY_DELAY
        .saturating_mul(1u32 << failures.saturating_sub(1).min(8))
        .min(MAX_RETRY_DELAY)
}

impl Rotation {
    /// `pending`: the store was left in the middle of a rotation ([`JournalStore::rotation_pending`]).
    pub fn new(pending: bool, params: RotationParams, enabled: Arc<AtomicBool>) -> Self {
        let step_ms = u64::try_from(params.step.as_millis())
            .unwrap_or(u64::MAX)
            .max(1);
        let spread_ms = u64::try_from(params.spread.as_millis()).unwrap_or(u64::MAX);
        Self {
            enabled,
            period: params.period,
            steps_per_pass: (spread_ms / step_ms).max(1),
            step: params.step,
            escalate_after: params.escalate_after.max(1),
            state: State::Idle,
            last_finished: (!pending).then(Instant::now),
            pending_since: None,
            last_alarm: None,
            failures: 0,
            hold_until: None,
        }
    }

    pub fn is_pending(&self) -> bool {
        self.pending_since.is_some()
    }

    /// Failed attempts in a row since the last finished rotation.
    pub fn failures(&self) -> u32 {
        self.failures
    }

    /// The rotation has failed `escalate_after` times in a row: the driver sheds new games.
    pub fn escalated(&self) -> bool {
        self.failures >= self.escalate_after
    }

    fn due(&self, now: Instant) -> bool {
        match self.last_finished {
            None => true,
            Some(last) => now.saturating_duration_since(last) >= self.period,
        }
    }

    /// One look at the rotation: start, advance, confirm or restart it. A retriable store
    /// error is absorbed (counted, backed off, see the module docs); an `Err` is a store error
    /// no retry can fix and the caller must treat it as fatal.
    pub async fn poll<S: JournalStore>(
        &mut self,
        store: &mut S,
        shards: &[ShardLink],
        metrics: &StoreMetrics,
        now: Instant,
    ) -> Result<(), StoreError> {
        if !self.enabled.load(Ordering::Acquire) {
            return Ok(());
        }
        if self.hold_until.is_some_and(|at| now < at) {
            self.report(metrics, now);
            return Ok(());
        }
        let begin_due = match &self.state {
            State::Idle => self.due(now),
            State::Retry { at } => now >= *at,
            State::Running { .. } => false,
        };
        let result = if matches!(self.state, State::Running { .. }) {
            self.advance(store, shards, metrics, now).await
        } else if begin_due && !recoveries_pending(shards) {
            self.begin(store, shards, now).await
        } else {
            Ok(())
        };
        if let Err(error) = result {
            self.store_failed(error, metrics, now)?;
        }
        self.report(metrics, now);
        Ok(())
    }

    /// A journal record (a live game's snapshot, say) was set aside by the writer because it can
    /// never be stored. While a pass runs that pass is failed: confirming it would delete the old
    /// table, which may hold the game's only copy. The next attempt starts after the back-off.
    pub fn unstorable_record(&mut self, game_id: u64, metrics: &StoreMetrics, now: Instant) {
        if !matches!(self.state, State::Running { .. }) {
            return;
        }
        self.register_failure(metrics, now);
        self.state = State::Retry {
            at: now + retry_delay(self.failures),
        };
        tracing::error!(
            game_id,
            failures = self.failures,
            "a journal record of a live game could never be stored during a rotation pass: the \
             pass is failed and the old journal table is kept"
        );
    }

    fn register_failure(&mut self, metrics: &StoreMetrics, now: Instant) {
        self.failures = self.failures.saturating_add(1);
        metrics
            .rotation_failures_total
            .fetch_add(1, Ordering::Relaxed);
        self.pending_since.get_or_insert(now);
    }

    /// Books a store error of the rotation: retriable ones back off, others are returned.
    fn store_failed(
        &mut self,
        error: StoreError,
        metrics: &StoreMetrics,
        now: Instant,
    ) -> Result<(), StoreError> {
        if error.class() != ErrorClass::Retriable {
            return Err(error);
        }
        self.register_failure(metrics, now);
        let delay = retry_delay(self.failures);
        self.hold_until = Some(now + delay);
        if self.escalated() {
            tracing::error!(%error, failures = self.failures, retry_s = delay.as_secs(), "rotation step failed");
        } else {
            tracing::warn!(%error, failures = self.failures, retry_s = delay.as_secs(), "rotation step failed, will retry");
        }
        Ok(())
    }

    async fn begin<S: JournalStore>(
        &mut self,
        store: &mut S,
        shards: &[ShardLink],
        now: Instant,
    ) -> Result<(), StoreError> {
        let begun = store.begin_rotation().await?;
        tracing::info!(
            table = begun.table,
            restarted = begun.restarted,
            "rotation begins"
        );
        self.pending_since.get_or_insert(now);
        self.state = State::Running {
            shards: shards
                .iter()
                .map(|_| ShardPass {
                    phase: Phase::NeedBegin,
                    before: 0,
                })
                .collect(),
            next_step: now,
        };
        Ok(())
    }

    async fn advance<S: JournalStore>(
        &mut self,
        store: &mut S,
        shards: &[ShardLink],
        metrics: &StoreMetrics,
        now: Instant,
    ) -> Result<(), StoreError> {
        let State::Running {
            shards: passes,
            next_step,
        } = &mut self.state
        else {
            return Ok(());
        };
        let step_due = now >= *next_step;
        if step_due {
            *next_step = now + self.step;
        }
        let mut failed = None;
        for (link, pass) in shards.iter().zip(passes.iter_mut()) {
            if pass.phase == Phase::Done {
                continue;
            }
            let shared = &link.shared;
            let limit = step_limit(shared, self.steps_per_pass);
            match pass.phase {
                Phase::NeedBegin => {
                    if shared.recoveries_pending() == 0 {
                        pass.before = shared.rotation().map_or(0, |p| p.pass);
                        let begin = Input::Snapshot { limit, begin: true };
                        if link.tx.try_send(begin).is_ok() {
                            pass.phase = Phase::BeginSent;
                        }
                    }
                }
                Phase::BeginSent => {
                    let Some(progress) = shared.rotation() else {
                        continue;
                    };
                    if progress.pass <= pass.before {
                        if progress.deferred {
                            pass.phase = Phase::NeedBegin;
                        }
                        continue;
                    }
                    if let Some(game) = progress.failed {
                        failed = Some(game);
                    } else if progress.wrapped {
                        if shared.rotation_confirmed().is_some_and(|p| p > pass.before) {
                            pass.phase = Phase::Done;
                        }
                    } else if step_due {
                        let _ = link.tx.try_send(Input::Snapshot {
                            limit,
                            begin: false,
                        });
                    }
                }
                Phase::Done => {}
            }
        }
        if let Some(game) = failed {
            self.register_failure(metrics, now);
            tracing::error!(
                game_id = game,
                failures = self.failures,
                "rotation pass failed: a snapshot could not be captured; starting it again"
            );
            self.state = State::Retry {
                at: now + retry_delay(self.failures),
            };
            return Ok(());
        }
        if passes.iter().all(|p| p.phase == Phase::Done) {
            let done = store.finish_rotation().await?;
            metrics.rotations_total.fetch_add(1, Ordering::Relaxed);
            metrics
                .rotation_last_rows
                .store(done.rows_deleted, Ordering::Relaxed);
            metrics.rotation_last_stall_ms.store(
                u64::try_from(done.duration.as_millis()).unwrap_or(u64::MAX),
                Ordering::Relaxed,
            );
            self.state = State::Idle;
            self.last_finished = Some(now);
            self.pending_since = None;
            self.last_alarm = None;
            self.failures = 0;
            self.hold_until = None;
            tracing::info!(
                table = done.table,
                rows = done.rows_deleted,
                stall_ms = u64::try_from(done.duration.as_millis()).unwrap_or(u64::MAX),
                "rotation finished"
            );
        }
        Ok(())
    }

    /// Publishes the failure counter and the pending-time alarm.
    fn report(&mut self, metrics: &StoreMetrics, now: Instant) {
        metrics
            .rotation_consecutive_failures
            .store(u64::from(self.failures), Ordering::Relaxed);
        let Some(since) = self.pending_since else {
            metrics.rotation_pending_seconds.store(0, Ordering::Relaxed);
            return;
        };
        let pending = now.saturating_duration_since(since);
        metrics
            .rotation_pending_seconds
            .store(pending.as_secs(), Ordering::Relaxed);
        if pending > self.period * 2
            && self
                .last_alarm
                .is_none_or(|at| now.saturating_duration_since(at) >= self.period)
        {
            self.last_alarm = Some(now);
            tracing::error!(
                pending_s = pending.as_secs(),
                "journal rotation has been pending for more than two periods; the old journal \
                 table is not being dropped and the journal grows"
            );
        }
    }
}

fn recoveries_pending(shards: &[ShardLink]) -> bool {
    shards.iter().any(|s| s.shared.recoveries_pending() > 0)
}

/// Games to snapshot in one step: the shard's live games spread over the pass.
fn step_limit(shared: &Shared, steps_per_pass: u64) -> u32 {
    let m = shared.metrics();
    let live = (m.games_created + m.games_recovered).saturating_sub(m.games_ended);
    u32::try_from(live.div_ceil(steps_per_pass).max(MIN_STEP)).unwrap_or(u32::MAX)
}

#[cfg(test)]
mod tests {
    use arena_core::codec::{CreateRec, JournalRec, SnapshotRec, Status};
    use arena_store::{CheckpointStats, Store, StoreConfig};

    use super::*;
    use crate::store_double::{Double, Mode, Script};

    fn params(escalate_after: u32) -> RotationParams {
        RotationParams {
            period: Duration::from_secs(20),
            spread: Duration::from_secs(5),
            step: Duration::from_millis(100),
            escalate_after,
        }
    }

    fn metrics() -> Arc<StoreMetrics> {
        StoreMetrics::new(Arc::new(CheckpointStats::default()))
    }

    /// A rotation over no shards (every pass is confirmed at once), already due.
    fn rotation(escalate_after: u32) -> Rotation {
        Rotation::new(
            true,
            params(escalate_after),
            Arc::new(AtomicBool::new(true)),
        )
    }

    #[test]
    fn the_retry_delay_doubles_to_a_cap() {
        let secs: Vec<u64> = (1..=6).map(|n| retry_delay(n).as_secs()).collect();
        assert_eq!(secs, [1, 2, 4, 8, 10, 10]);
    }

    #[tokio::test]
    async fn a_failing_finish_backs_off_counts_and_escalates_then_resets() {
        let script = Script::default();
        script.finish(Mode::Busy);
        let mut store: Double = script.store(true);
        let (m, mut r) = (metrics(), rotation(3));
        let t0 = Instant::now();
        let mut at = t0;
        // begin, then the finish that fails.
        r.poll(&mut store, &[], &m, at).await.unwrap();
        r.poll(&mut store, &[], &m, at).await.unwrap();
        assert_eq!(
            (r.failures(), script.0.finishes.load(Ordering::SeqCst)),
            (1, 1)
        );
        // Held back: no store call before the delay is over.
        at += Duration::from_millis(500);
        r.poll(&mut store, &[], &m, at).await.unwrap();
        assert_eq!(script.0.finishes.load(Ordering::SeqCst), 1);
        assert_eq!(m.rotation_consecutive_failures.load(Ordering::Relaxed), 1);
        for want in [2, 3] {
            at += Duration::from_secs(11);
            r.poll(&mut store, &[], &m, at).await.unwrap();
            assert_eq!(r.failures(), want);
        }
        assert!(r.escalated(), "three failures in a row");
        assert_eq!(m.rotation_failures_total.load(Ordering::Relaxed), 3);
        assert!(m.rotation_pending_seconds.load(Ordering::Relaxed) >= 20);
        script.finish(Mode::Ok);
        at += Duration::from_secs(11);
        r.poll(&mut store, &[], &m, at).await.unwrap();
        assert!(!r.escalated() && r.failures() == 0 && !r.is_pending());
        assert_eq!(m.rotations_total.load(Ordering::Relaxed), 1);
        assert_eq!(m.rotation_consecutive_failures.load(Ordering::Relaxed), 0);
        assert_eq!(m.rotation_pending_seconds.load(Ordering::Relaxed), 0);
    }

    #[tokio::test]
    async fn a_failing_begin_is_retried_without_a_pass() {
        let script = Script::default();
        script.begin(Mode::Busy);
        let mut store = script.store(false);
        let (m, mut r) = (metrics(), rotation(5));
        let at = Instant::now() + Duration::from_secs(25);
        r.poll(&mut store, &[], &m, at).await.unwrap();
        assert_eq!(
            (r.failures(), script.0.begins.load(Ordering::SeqCst)),
            (1, 1)
        );
        assert!(
            r.is_pending(),
            "the alarm clock runs from the first failure"
        );
        r.poll(&mut store, &[], &m, at + Duration::from_secs(2))
            .await
            .unwrap();
        assert_eq!(script.0.begins.load(Ordering::SeqCst), 2);
    }

    #[tokio::test]
    async fn an_error_no_retry_can_fix_is_returned() {
        let script = Script::default();
        script.finish(Mode::Fatal);
        let mut store = script.store(true);
        let (m, mut r) = (metrics(), rotation(5));
        let at = Instant::now();
        r.poll(&mut store, &[], &m, at).await.unwrap();
        assert!(r.poll(&mut store, &[], &m, at).await.is_err());
    }

    #[tokio::test]
    async fn an_unstorable_record_fails_the_running_pass_and_the_old_table_is_kept() {
        let script = Script::default();
        let mut store = script.store(true);
        let (m, mut r) = (metrics(), rotation(5));
        let at = Instant::now();
        r.poll(&mut store, &[], &m, at).await.unwrap();
        r.unstorable_record(7, &m, at);
        assert_eq!(r.failures(), 1);
        r.poll(&mut store, &[], &m, at + Duration::from_millis(500))
            .await
            .unwrap();
        assert_eq!(script.0.finishes.load(Ordering::SeqCst), 0, "not confirmed");
        assert_eq!(script.0.begins.load(Ordering::SeqCst), 1);
        r.poll(&mut store, &[], &m, at + Duration::from_millis(1_100))
            .await
            .unwrap();
        assert_eq!(
            script.0.begins.load(Ordering::SeqCst),
            2,
            "a new pass starts"
        );
        // Outside a pass the same news changes nothing.
        let mut idle = rotation(5);
        idle.unstorable_record(7, &m, at);
        assert_eq!(idle.failures(), 0);
    }

    fn snapshot(game: u64) -> JournalRec {
        JournalRec::Snapshot(SnapshotRec {
            header: CreateRec {
                game_id: game,
                white: 1,
                black: 2,
                initial_cs: 18_000,
                increment_cs: 0,
                rated: false,
                perf: 1,
                start_ms: 1,
                flags: 0,
                source_id: 0,
            },
            moves: Vec::new(),
            clk_cs: Vec::new(),
            white_cs: 18_000,
            black_cs: 18_000,
            status: Status::Started,
        })
    }

    #[tokio::test]
    async fn a_crash_between_begin_and_finish_leaves_both_tables_and_a_rotation_due_at_once() {
        let dir = tempfile::tempdir().unwrap();
        let cfg = StoreConfig::new(dir.path().join("data").join("arena.db"));
        let mut store = Store::open(&cfg).await.unwrap();
        store.writer.write_batch(&[snapshot(1)], &[]).await.unwrap();
        store.writer.begin_rotation().await.unwrap();
        // The new table holds a newer snapshot of game 1 and the only record of game 2.
        store
            .writer
            .write_batch(&[snapshot(1), snapshot(2)], &[])
            .await
            .unwrap();
        // "Crash": nothing finishes the rotation.
        drop(store);

        // A dropped store closes its connections on sqlx's worker threads, so on a fast Linux
        // runner the file can still be locked for a moment; a real restart is a new process.
        let mut store = {
            let mut tries = 0;
            loop {
                match Store::open(&cfg).await {
                    Ok(store) => break store,
                    Err(_) if tries < 100 => {
                        tries += 1;
                        tokio::time::sleep(Duration::from_millis(20)).await;
                    }
                    Err(err) => panic!("reopen failed after retries: {err}"),
                }
            }
        };
        assert!(
            store.writer.rotation_pending(),
            "the interrupted rotation is remembered"
        );
        let recovery = store.reader.recover().await.unwrap();
        let mut games: Vec<u64> = recovery
            .games
            .iter()
            .map(|g| g.snapshot.header.game_id)
            .collect();
        games.sort_unstable();
        assert_eq!(games, [1, 2], "both tables are read");

        let m = metrics();
        let mut r = Rotation::new(
            store.writer.rotation_pending(),
            params(5),
            Arc::new(AtomicBool::new(true)),
        );
        let now = Instant::now();
        r.poll(&mut store.writer, &[], &m, now).await.unwrap();
        r.poll(&mut store.writer, &[], &m, now).await.unwrap();
        assert_eq!(m.rotations_total.load(Ordering::Relaxed), 1, "due at once");
        assert!(!store.writer.rotation_pending());
        let recovery = store.reader.recover().await.unwrap();
        assert_eq!(recovery.games.len(), 2, "the new table carries both games");
    }
}
