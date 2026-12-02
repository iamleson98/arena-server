//! The journal rotation driver: one pass of `Input::Snapshot` steps over every shard, confirmed
//! shard by shard, then `Rotator::confirm` (the writer empties the old table).
//!
//! It runs inside the driver task (the writer is its only user) and never blocks: the shard
//! queues are written with `try_send` and the shards' progress is read from `Shared`.
//!
//! A pass is confirmed when **every** shard reports `rotation_confirmed()` for a pass it began
//! after this attempt's `begin_rotation` (its pass number is above the one it had when we sent
//! the begin), so a pass left over from before the table flip can never be taken for this
//! one. A shard that cannot capture a snapshot fails the pass; the attempt is restarted with
//! another `begin` (the writer does not flip again while `rotating`). A shard that answers
//! `deferred` (recoveries pending) gets the begin again. A rotation pending for more than two
//! periods is an alarm (`arena_rotation_pending_seconds`, a log line each period): the old
//! table cannot be dropped and the journal grows.

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use arena_store::{Rotator, StoreError, Writer};
use tokio::sync::mpsc;

use crate::shard::{Input, Shared};
use crate::store_metrics::StoreMetrics;

/// A shard as the driver sees it.
#[derive(Clone)]
pub struct ShardLink {
    pub tx: mpsc::Sender<Input>,
    pub shared: Arc<Shared>,
}

/// Wait after a failed pass before the next attempt.
const RETRY_DELAY: Duration = Duration::from_secs(1);
/// Fewest games a step snapshots per shard.
const MIN_STEP: u64 = 16;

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
    rotator: Rotator,
    enabled: Arc<AtomicBool>,
    period: Duration,
    steps_per_pass: u64,
    step: Duration,
    state: State,
    pending_since: Option<Instant>,
    last_alarm: Option<Instant>,
}

impl Rotation {
    pub fn new(
        writer: &Writer,
        period: Duration,
        spread: Duration,
        step: Duration,
        enabled: Arc<AtomicBool>,
    ) -> Self {
        let step_ms = u64::try_from(step.as_millis()).unwrap_or(u64::MAX).max(1);
        let spread_ms = u64::try_from(spread.as_millis()).unwrap_or(u64::MAX);
        Self {
            rotator: Rotator::new(writer, period, Instant::now()),
            enabled,
            period,
            steps_per_pass: (spread_ms / step_ms).max(1),
            step,
            state: State::Idle,
            pending_since: None,
            last_alarm: None,
        }
    }

    pub fn is_pending(&self) -> bool {
        self.pending_since.is_some()
    }

    /// One look at the rotation: start, advance, confirm or restart it. An `Err` is a writer
    /// failure (the caller applies the retry policy); the rotation state is intact and the
    /// next call carries on.
    pub async fn poll(
        &mut self,
        writer: &mut Writer,
        shards: &[ShardLink],
        metrics: &StoreMetrics,
        now: Instant,
    ) -> Result<(), StoreError> {
        if !self.enabled.load(Ordering::Acquire) {
            return Ok(());
        }
        match &self.state {
            State::Idle => {
                if self.rotator.due(now) && !recoveries_pending(shards) {
                    self.begin(writer, shards, now).await?;
                }
            }
            State::Retry { at } => {
                if now >= *at && !recoveries_pending(shards) {
                    self.begin(writer, shards, now).await?;
                }
            }
            State::Running { .. } => self.advance(writer, shards, metrics, now).await?,
        }
        self.alarm(metrics, now);
        Ok(())
    }

    async fn begin(
        &mut self,
        writer: &mut Writer,
        shards: &[ShardLink],
        now: Instant,
    ) -> Result<(), StoreError> {
        let begun = self.rotator.begin(writer).await?;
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

    async fn advance(
        &mut self,
        writer: &mut Writer,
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
            metrics
                .rotation_failures_total
                .fetch_add(1, Ordering::Relaxed);
            tracing::error!(
                game_id = game,
                "rotation pass failed: a snapshot could not be captured; starting it again"
            );
            self.state = State::Retry {
                at: now + RETRY_DELAY,
            };
            return Ok(());
        }
        if passes.iter().all(|p| p.phase == Phase::Done) {
            let done = self.rotator.confirm(writer, now).await?;
            metrics.rotations_total.fetch_add(1, Ordering::Relaxed);
            metrics
                .rotation_last_rows
                .store(done.rows_deleted, Ordering::Relaxed);
            metrics.rotation_last_stall_ms.store(
                u64::try_from(done.duration.as_millis()).unwrap_or(u64::MAX),
                Ordering::Relaxed,
            );
            self.state = State::Idle;
            self.pending_since = None;
            self.last_alarm = None;
            metrics.rotation_pending_seconds.store(0, Ordering::Relaxed);
            tracing::info!(
                table = done.table,
                rows = done.rows_deleted,
                stall_ms = u64::try_from(done.duration.as_millis()).unwrap_or(u64::MAX),
                "rotation finished"
            );
        }
        Ok(())
    }

    fn alarm(&mut self, metrics: &StoreMetrics, now: Instant) {
        let Some(since) = self.pending_since else {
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
