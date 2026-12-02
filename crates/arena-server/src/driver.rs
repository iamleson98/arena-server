//! The journal driver: the one task that owns the store's [`Writer`] (`docs/ARCHITECTURE.md`
//! §6).
//!
//! Every tick (10 ms) or when a shard buffer reaches `FLUSH_RECORDS` it takes every shard's
//! [`JournalBuf`](crate::shard::JournalBuf) in shard order, writes the records and the batch's
//! ended games in **one transaction** and only then publishes each shard's committed mark in
//! order, which releases the gated `start` and `end` frames. A failed batch is kept and written
//! again before anything newer is taken; it is never dropped. The writer is never wrapped in
//! `select!` or a timeout: a cancelled commit would leave the connection in an unknown state.
//!
//! # Error policy (by `StoreError::class`)
//!
//! * **Retriable** (BUSY after the writer's retries, FULL, IOERR, a dead connection): back off
//!   (doubling, capped), shed at once (`Admission::set_shed_games` and `set_shedding`), rebuild
//!   the connection (`Writer::reopen`) after `reopen_after_failures` failures in a row, and
//!   after `not_ready_after` of continuous failure make `/readyz` 503. Running games continue
//!   in memory. Everything clears when a batch commits.
//! * **Poison**: the writer quarantines such items itself and never returns them as an error;
//!   should one come back anyway, the batch is written item by item and the offending item is
//!   set aside (log and `quarantined_total`). The shard still releases the game's `end` frame:
//!   the result stands, it is only never archived or rated (D-31).
//! * **Fatal** (corruption, read-only or missing file, a newer schema): the task ends with an
//!   error; the supervisor makes the process exit non-zero and systemd restarts it.
//!
//! # Shedding by `journal_age`
//!
//! `journal_age` is the age of the oldest record that is not durable (buffered, or in the batch
//! being written or retried). Above `shed_games_age` (250 ms) new seeks and challenges are
//! refused; above `shed_sockets_age` (2 s) new sockets of users without a live game are
//! refused. Both clear below half the threshold. A separate task evaluates it every 20 ms, so
//! shedding reacts while the driver is blocked inside a slow or failing write.
//!
//! Rotation runs in the same task ([`crate::rotate`]); [`DriverHandle::enable_rotation`] turns
//! it on once recovery is complete.

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::{Duration, Instant};

use arena_core::codec::JournalRec;
use arena_store::{CommitInfo, EndedGame, ErrorClass, StoreError, Writer};
use thiserror::Error;
use tokio::sync::{Notify, oneshot};
use tokio::task::JoinHandle;
use tokio::time::{MissedTickBehavior, interval, sleep};

/// How often the shedder looks at `journal_age`.
const SHED_EVERY: Duration = Duration::from_millis(20);

use crate::admission::Admission;
use crate::config::Config;
use crate::rotate::{Rotation, ShardLink};
use crate::shard::Ended;
use crate::store_metrics::StoreMetrics;
use crate::supervisor::Supervisor;

#[derive(Debug, Clone)]
pub struct DriverConfig {
    pub tick: Duration,
    pub shed_games_age: Duration,
    pub shed_sockets_age: Duration,
    pub not_ready_after: Duration,
    pub reopen_after_failures: u32,
    pub backoff_initial: Duration,
    pub backoff_cap: Duration,
    pub final_flush_timeout: Duration,
    pub rotation_period: Duration,
    pub rotation_spread: Duration,
    pub rotation_step: Duration,
}

impl DriverConfig {
    pub fn from_config(config: &Config) -> Self {
        let j = &config.journal;
        let ms = Duration::from_millis;
        Self {
            tick: ms(j.tick_ms),
            shed_games_age: ms(j.shed_games_age_ms),
            shed_sockets_age: ms(j.shed_sockets_age_ms),
            not_ready_after: ms(j.not_ready_after_ms),
            reopen_after_failures: j.reopen_after_failures,
            backoff_initial: ms(j.backoff_initial_ms),
            backoff_cap: ms(j.backoff_cap_ms),
            final_flush_timeout: ms(j.final_flush_timeout_ms),
            rotation_period: ms(config.store.rotation_period_ms),
            rotation_spread: ms(j.rotation_spread_ms),
            rotation_step: ms(j.rotation_step_ms),
        }
    }
}

/// What the driver works with.
pub struct DriverDeps {
    pub shards: Vec<ShardLink>,
    pub admission: Arc<Admission>,
    pub metrics: Arc<StoreMetrics>,
    pub flush_wake: Arc<Notify>,
    pub supervisor: Supervisor,
}

#[derive(Debug, Error)]
pub enum DriverError {
    /// The store reported an error no retry can fix.
    #[error("store failure the driver cannot recover from: {0}")]
    Fatal(#[from] StoreError),
    #[error("the driver task panicked")]
    Panicked,
}

/// What a stopped driver leaves behind.
pub struct DriverExit {
    pub writer: Writer,
    /// Records that could not be written before the final flush gave up (0 on a clean stop).
    pub lost_records: usize,
}

/// A running driver.
pub struct DriverHandle {
    stop: Option<oneshot::Sender<()>>,
    join: JoinHandle<Result<DriverExit, DriverError>>,
    shedder: JoinHandle<()>,
    rotation: Arc<AtomicBool>,
}

impl DriverHandle {
    /// Allows journal rotation (off until recovery has been archived, `startup`).
    pub fn enable_rotation(&self) {
        self.rotation.store(true, Ordering::Release);
    }

    /// Final flush of every buffer (retrying until `final_flush_timeout`), then returns the
    /// writer.
    pub async fn stop(mut self) -> Result<DriverExit, DriverError> {
        if let Some(stop) = self.stop.take() {
            let _ = stop.send(());
        }
        let exit = self.join.await.map_err(|_| DriverError::Panicked);
        self.shedder.abort();
        exit?
    }
}

/// Spawns the driver on the current runtime.
pub fn spawn(writer: Writer, cfg: DriverConfig, deps: DriverDeps) -> DriverHandle {
    let (stop, stopped) = oneshot::channel();
    let rotation = Arc::new(AtomicBool::new(false));
    let guard = deps.supervisor.guard("driver");
    let shared = Arc::new(DriverShared::default());
    let shedder = Shedder {
        cfg: cfg.clone(),
        shards: deps.shards.clone(),
        admission: Arc::clone(&deps.admission),
        metrics: Arc::clone(&deps.metrics),
        shared: Arc::clone(&shared),
        games_on: false,
        sockets_on: false,
    };
    let shed_guard = deps.supervisor.guard("shedder");
    let driver = Driver::new(writer, cfg, deps, shared, Arc::clone(&rotation));
    let join = tokio::spawn(async move {
        let _guard = guard;
        driver.run(stopped).await
    });
    let shedder = tokio::spawn(async move {
        let _guard = shed_guard;
        shedder.run().await;
    });
    DriverHandle {
        stop: Some(stop),
        join,
        shedder,
        rotation,
    }
}

/// What the driver tells the shedder.
struct DriverShared {
    epoch: Instant,
    /// When the oldest record of the batch being written or retried was appended, as
    /// milliseconds since `epoch` plus one; 0 when no batch is in flight.
    in_flight_since_ms: AtomicU64,
    /// The store is failing (a batch or a rotation step failed and nothing has succeeded since).
    failing: AtomicBool,
    /// Records in the batch in flight.
    in_flight_records: AtomicU64,
}

impl Default for DriverShared {
    fn default() -> Self {
        Self {
            epoch: Instant::now(),
            in_flight_since_ms: AtomicU64::new(0),
            failing: AtomicBool::new(false),
            in_flight_records: AtomicU64::new(0),
        }
    }
}

impl DriverShared {
    fn publish(&self, batch: Option<&Prepared>) {
        let since = batch.and_then(|b| b.oldest).map_or(0, |at| {
            u64::try_from(at.saturating_duration_since(self.epoch).as_millis())
                .unwrap_or(u64::MAX - 1)
                + 1
        });
        self.in_flight_since_ms.store(since, Ordering::Release);
        self.in_flight_records.store(
            batch.map_or(0, |b| (b.records.len() + b.ended.len()) as u64),
            Ordering::Release,
        );
    }

    fn in_flight_since(&self) -> Option<Instant> {
        match self.in_flight_since_ms.load(Ordering::Acquire) {
            0 => None,
            ms => Some(self.epoch + Duration::from_millis(ms - 1)),
        }
    }
}

/// Evaluates `journal_age` and sets the shedding flags (see the module docs).
struct Shedder {
    cfg: DriverConfig,
    shards: Vec<ShardLink>,
    admission: Arc<Admission>,
    metrics: Arc<StoreMetrics>,
    shared: Arc<DriverShared>,
    games_on: bool,
    sockets_on: bool,
}

impl Shedder {
    async fn run(mut self) {
        let mut tick = interval(SHED_EVERY);
        tick.set_missed_tick_behavior(MissedTickBehavior::Skip);
        loop {
            tick.tick().await;
            self.evaluate();
        }
    }

    /// `journal_age`: the oldest record that is not durable yet, and how many wait.
    fn journal_age(&self) -> (Duration, u64) {
        let mut oldest = self.shared.in_flight_since();
        let mut pending = self.shared.in_flight_records.load(Ordering::Acquire);
        for link in &self.shards {
            let (count, since) = link.shared.journal.pending_since();
            pending += count as u64;
            oldest = match (oldest, since) {
                (Some(a), Some(b)) => Some(a.min(b)),
                (a, b) => a.or(b),
            };
        }
        (oldest.map_or(Duration::ZERO, |at| at.elapsed()), pending)
    }

    fn evaluate(&mut self) {
        let (age, pending) = self.journal_age();
        let m = &self.metrics;
        m.journal_age_ms.store(
            u64::try_from(age.as_millis()).unwrap_or(u64::MAX),
            Ordering::Relaxed,
        );
        m.pending_records.store(pending, Ordering::Relaxed);
        self.games_on = hysteresis(age, self.cfg.shed_games_age, self.games_on);
        self.sockets_on = hysteresis(age, self.cfg.shed_sockets_age, self.sockets_on);
        let failing = self.shared.failing.load(Ordering::Acquire);
        apply_shedding(
            &self.admission,
            m,
            failing || self.games_on,
            failing || self.sockets_on,
        );
    }
}

fn apply_shedding(admission: &Admission, metrics: &StoreMetrics, games: bool, sockets: bool) {
    if admission.is_shedding_games() != games {
        tracing::warn!(on = games, "shedding new games");
        admission.set_shed_games(games);
    }
    if admission.is_shedding() != sockets {
        tracing::warn!(
            on = sockets,
            "shedding sockets of users without a live game"
        );
        admission.set_shedding(sockets);
    }
    metrics
        .shedding_games
        .store(u64::from(games), Ordering::Relaxed);
    metrics
        .shedding_sockets
        .store(u64::from(sockets), Ordering::Relaxed);
}

/// A taken batch waiting to be written: the shards' records in order, the ended games and the
/// marks to publish once it is durable.
struct Prepared {
    records: Vec<JournalRec>,
    ended: Vec<EndedGame>,
    marks: Vec<(usize, u64)>,
    oldest: Option<Instant>,
    /// Poison fallback: write item by item from these cursors.
    isolate: bool,
    records_done: usize,
    ended_done: usize,
}

struct Driver {
    writer: Writer,
    cfg: DriverConfig,
    deps: DriverDeps,
    rotation: Rotation,
    held: Option<Prepared>,
    failures: u32,
    failing_since: Option<Instant>,
    backoff: Duration,
    marked_unready: bool,
    shared: Arc<DriverShared>,
}

fn to_ended_game(e: Ended) -> EndedGame {
    EndedGame {
        header: e.header,
        status: e.status,
        outcome: e.outcome,
        end_ms: e.end_ms,
        moves: e.moves,
        clk_cs: e.clk_cs,
        rating_hints: e.rating_hints,
    }
}

impl Driver {
    fn new(
        writer: Writer,
        cfg: DriverConfig,
        deps: DriverDeps,
        shared: Arc<DriverShared>,
        rotation: Arc<AtomicBool>,
    ) -> Self {
        let rotation = Rotation::new(
            &writer,
            cfg.rotation_period,
            cfg.rotation_spread,
            cfg.rotation_step,
            rotation,
        );
        Self {
            backoff: cfg.backoff_initial,
            writer,
            cfg,
            deps,
            rotation,
            held: None,
            failures: 0,
            failing_since: None,
            marked_unready: false,
            shared,
        }
    }

    async fn run(mut self, mut stop: oneshot::Receiver<()>) -> Result<DriverExit, DriverError> {
        let mut tick = interval(self.cfg.tick);
        tick.set_missed_tick_behavior(MissedTickBehavior::Delay);
        let wake = Arc::clone(&self.deps.flush_wake);
        loop {
            tokio::select! {
                _ = tick.tick() => {}
                () = wake.notified() => {}
                _ = &mut stop => break,
            }
            self.step().await?;
        }
        Ok(self.final_flush().await)
    }

    /// One iteration: write what the shards produced, advance the rotation.
    async fn step(&mut self) -> Result<(), DriverError> {
        if self.write_pending().await? {
            self.rotate().await?;
        }
        Ok(())
    }

    async fn rotate(&mut self) -> Result<(), DriverError> {
        let result = self
            .rotation
            .poll(
                &mut self.writer,
                &self.deps.shards,
                &self.deps.metrics,
                Instant::now(),
            )
            .await;
        match result {
            Ok(()) => {
                // Nothing is waiting to be written and the writer answered: a failure that
                // came from the rotation itself (no batch to retry) is over.
                if self.held.is_none() && self.failing_since.is_some() {
                    self.recovered();
                }
                Ok(())
            }
            Err(error) => self.on_error(error, "rotation").await,
        }
    }

    /// Takes every shard's buffer (when no failed batch is waiting) and writes it. Returns
    /// whether the write went through (or there was nothing to write).
    async fn write_pending(&mut self) -> Result<bool, DriverError> {
        if self.held.is_none() {
            self.held = self.take_all();
        }
        let Some(mut batch) = self.held.take() else {
            return Ok(true);
        };
        self.shared.publish(Some(&batch));
        match self.write_prepared(&mut batch).await {
            Ok(()) => {
                for &(shard, mark) in &batch.marks {
                    self.deps.shards[shard].shared.journal.commit(mark);
                }
                self.shared.publish(None);
                self.recovered();
                Ok(true)
            }
            Err(error) => {
                self.held = Some(batch);
                self.on_error(error, "journal batch").await?;
                Ok(false)
            }
        }
    }

    fn take_all(&self) -> Option<Prepared> {
        let mut prepared = Prepared {
            records: Vec::new(),
            ended: Vec::new(),
            marks: Vec::new(),
            oldest: None,
            isolate: false,
            records_done: 0,
            ended_done: 0,
        };
        for (index, link) in self.deps.shards.iter().enumerate() {
            let mut batch = link.shared.journal.take();
            if batch.records.is_empty() && batch.ended.is_empty() {
                continue;
            }
            prepared.records.append(&mut batch.records);
            prepared
                .ended
                .extend(batch.ended.into_iter().map(to_ended_game));
            prepared.marks.push((index, batch.mark));
            prepared.oldest = match (prepared.oldest, batch.oldest) {
                (Some(a), Some(b)) => Some(a.min(b)),
                (a, b) => a.or(b),
            };
        }
        (!prepared.marks.is_empty()).then_some(prepared)
    }

    async fn write_prepared(&mut self, batch: &mut Prepared) -> Result<(), StoreError> {
        if !batch.isolate {
            match self.writer.write_batch(&batch.records, &batch.ended).await {
                Ok(info) => {
                    self.book(&info);
                    return Ok(());
                }
                Err(error) if error.class() == ErrorClass::Poison => {
                    tracing::error!(%error, "a batch was refused as poison; writing it item by item");
                    batch.isolate = true;
                }
                Err(error) => return Err(error),
            }
        }
        while batch.records_done < batch.records.len() {
            let one = std::slice::from_ref(&batch.records[batch.records_done]);
            self.write_item(one, &[], batch.records[batch.records_done].game_id())
                .await?;
            batch.records_done += 1;
        }
        while batch.ended_done < batch.ended.len() {
            let one = std::slice::from_ref(&batch.ended[batch.ended_done]);
            self.write_item(&[], one, batch.ended[batch.ended_done].header.game_id)
                .await?;
            batch.ended_done += 1;
        }
        Ok(())
    }

    async fn write_item(
        &mut self,
        records: &[JournalRec],
        ended: &[EndedGame],
        game_id: u64,
    ) -> Result<(), StoreError> {
        match self.writer.write_batch(records, ended).await {
            Ok(info) => {
                self.book(&info);
                Ok(())
            }
            Err(error) if error.class() == ErrorClass::Poison => {
                let m = &self.deps.metrics;
                m.quarantined_total.fetch_add(1, Ordering::Relaxed);
                if !ended.is_empty() {
                    m.quarantined_games_total.fetch_add(1, Ordering::Relaxed);
                }
                tracing::error!(game_id, %error, "item quarantined: it can never be stored");
                Ok(())
            }
            Err(error) => Err(error),
        }
    }

    fn book(&self, info: &CommitInfo) {
        self.deps.metrics.committed(info);
        for q in &info.quarantined {
            tracing::error!(
                game_id = q.game_id,
                reason = %q.reason,
                ended_game = q.ended,
                "item quarantined: it can never be stored; the game's end is still released"
            );
        }
        if info.rating_failures > 0 {
            tracing::warn!(
                games = info.rating_failures,
                "rating update refused for archived games"
            );
        }
    }

    /// Applies the error policy to a failed store call.
    async fn on_error(&mut self, error: StoreError, what: &'static str) -> Result<(), DriverError> {
        if error.class() != ErrorClass::Retriable {
            tracing::error!(%error, what, "fatal store error");
            self.deps.admission.set_unready(true);
            return Err(DriverError::Fatal(error));
        }
        let m = &self.deps.metrics;
        m.commit_failures_total.fetch_add(1, Ordering::Relaxed);
        self.failures = self.failures.saturating_add(1);
        m.consecutive_failures
            .store(u64::from(self.failures), Ordering::Relaxed);
        let now = Instant::now();
        let since = *self.failing_since.get_or_insert(now);
        tracing::warn!(%error, what, failures = self.failures, "store call failed, will retry");
        self.shared.failing.store(true, Ordering::Release);
        apply_shedding(&self.deps.admission, m, true, true);
        if now.saturating_duration_since(since) >= self.cfg.not_ready_after && !self.marked_unready
        {
            tracing::error!(
                failing_s = now.saturating_duration_since(since).as_secs(),
                "the store has been failing continuously: marking the server not ready (games \
                 continue in memory)"
            );
            self.marked_unready = true;
            self.deps.admission.set_unready(true);
            m.store_down.store(1, Ordering::Relaxed);
        }
        if self
            .failures
            .is_multiple_of(self.cfg.reopen_after_failures.max(1))
        {
            match self.writer.reopen().await {
                Ok(()) => {
                    m.reopens_total.fetch_add(1, Ordering::Relaxed);
                    tracing::warn!("writer connection rebuilt");
                }
                Err(error) => {
                    m.reopen_failures_total.fetch_add(1, Ordering::Relaxed);
                    tracing::warn!(%error, "rebuilding the writer connection failed");
                }
            }
        }
        sleep(self.backoff).await;
        self.backoff = (self.backoff * 2).min(self.cfg.backoff_cap);
        Ok(())
    }

    /// A batch committed: the store is healthy again.
    fn recovered(&mut self) {
        self.backoff = self.cfg.backoff_initial;
        self.failures = 0;
        self.deps
            .metrics
            .consecutive_failures
            .store(0, Ordering::Relaxed);
        if let Some(since) = self.failing_since.take() {
            self.shared.failing.store(false, Ordering::Release);
            tracing::info!(
                failed_s = since.elapsed().as_secs(),
                "the store recovered; shedding and readiness clear"
            );
        }
        if self.marked_unready {
            self.marked_unready = false;
            self.deps.admission.set_unready(false);
            self.deps.metrics.store_down.store(0, Ordering::Relaxed);
        }
    }

    /// Writes everything the shards still hold; keeps trying until `final_flush_timeout`.
    async fn final_flush(mut self) -> DriverExit {
        let deadline = Instant::now() + self.cfg.final_flush_timeout;
        let mut lost = 0;
        loop {
            if self.held.is_none() {
                self.held = self.take_all();
            }
            let Some(mut batch) = self.held.take() else {
                break;
            };
            self.shared.publish(Some(&batch));
            match self.write_prepared(&mut batch).await {
                Ok(()) => {
                    for &(shard, mark) in &batch.marks {
                        self.deps.shards[shard].shared.journal.commit(mark);
                    }
                    self.shared.publish(None);
                    self.recovered();
                }
                Err(error) => {
                    let retriable = error.class() == ErrorClass::Retriable;
                    if !retriable || Instant::now() >= deadline {
                        lost = batch.records.len() - batch.records_done;
                        tracing::error!(%error, lost, "final journal flush failed; the records are lost");
                        break;
                    }
                    self.held = Some(batch);
                    sleep(self.backoff).await;
                    self.backoff = (self.backoff * 2).min(self.cfg.backoff_cap);
                }
            }
        }
        DriverExit {
            writer: self.writer,
            lost_records: lost,
        }
    }
}

/// On above `threshold`, off again below half of it; in between the state holds.
fn hysteresis(age: Duration, threshold: Duration, on: bool) -> bool {
    if on {
        age >= threshold / 2
    } else {
        age > threshold
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn shedding_turns_on_above_and_off_below_half() {
        let t = Duration::from_millis(250);
        assert!(!hysteresis(Duration::from_millis(250), t, false));
        assert!(hysteresis(Duration::from_millis(251), t, false));
        assert!(hysteresis(Duration::from_millis(200), t, true));
        assert!(hysteresis(Duration::from_millis(125), t, true));
        assert!(!hysteresis(Duration::from_millis(124), t, true));
    }
}
