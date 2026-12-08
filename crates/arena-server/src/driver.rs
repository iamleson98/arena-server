//! The journal driver: the one task that owns the store's [`Writer`] (`docs/ARCHITECTURE.md`
//! §6).
//!
//! Every tick (10 ms) or when a shard buffer reaches `FLUSH_RECORDS` it takes every shard's
//! [`JournalBuf`](crate::shard::JournalBuf) in shard order (at most `max_batch_records`
//! records, so a backlog after an outage is written in bounded slices), writes the records and
//! the batch's ended games in **one transaction** and only then publishes each shard's committed
//! mark in order, which releases the gated `start` and `end` frames. A failed batch is kept and
//! written again before anything newer is taken; it is never dropped. The writer is never
//! wrapped in `select!` or a timeout: a cancelled commit would leave the connection in an unknown
//! state.
//!
//! # Error policy (by `StoreError::class`)
//!
//! * **Retriable** (BUSY after the writer's retries, FULL, IOERR, a dead connection): back off
//!   (doubling, capped), request shedding (new games and sockets), rebuild the connection
//!   (`Writer::reopen`) after `reopen_after_failures` failures in a row, and after
//!   `not_ready_after` of continuous failure request `/readyz` 503. Running games continue in
//!   memory. Everything clears when a batch commits.
//! * **Poison**: the writer quarantines such items itself and never returns them as an error;
//!   should one come back anyway, the batch is written item by item and the offending item is
//!   set aside (log and `quarantined_total`). The shard still releases the game's `end` frame:
//!   the result stands, it is only never archived or rated (D-31).
//! * **Fatal** (corruption, read-only or missing file, a newer schema): the task ends with an
//!   error; the supervisor makes the process exit non-zero and systemd restarts it.
//!
//! A failure of the **rotation** (`finish_rotation`, `begin_rotation`, a failed pass) is not a
//! writer failure: it has its own counter and back-off in [`crate::rotate::Rotation`], and only
//! after `rotation_escalate_after` failures in a row are new games shed (the journal grows
//! meanwhile, `arena_rotation_pending_seconds` alarms).
//!
//! # Shedding by `journal_age`
//!
//! `journal_age` is the age of the oldest record that is not durable (buffered, or in the batch
//! being written or retried). Above `shed_games_age` (250 ms) new seeks and challenges are
//! refused; above `shed_sockets_age` (2 s) new sockets of users without a live game are
//! refused. Both clear below half the threshold. Above `not_ready_after` (30 s) `/readyz` is
//! 503, whatever the cause: a writer that never returns from a call (a hung disk) is only seen
//! this way. A separate task, the **only** writer of the admission flags and of the matching
//! series, evaluates it every 20 ms, so shedding reacts while the driver is blocked inside a
//! slow or failing write. The driver asks for shedding through an atomic request word
//! ([`DriverShared`]).
//!
//! # Rating push (D-57)
//!
//! After every commit that archived rated games, the driver encodes one `rating` frame per game
//! ([`CommitInfo::ratings`]) and offers it (`try_send`, best effort) to every registered socket of
//! both players; guests and spectators never get it. Games archived by the start-up repair are
//! written before the driver exists and are not pushed.
//!
//! Rotation runs in the same task ([`crate::rotate`]); [`DriverHandle::enable_rotation`] turns
//! it on once recovery is complete.
//!
//! # Deny list (D-63)
//!
//! The admin API's bans reach the store through the same writer: [`BanWrite`]s queue on a
//! bounded channel ([`ban_queue`]) that the driver drains after each round of journal batches,
//! writing at most [`BAN_BATCH`] of them in one transaction and answering each caller once it
//! committed (or failed). A shard never waits on it, and a failed ban write is not a journal
//! failure. Its callers are answered `false` at once (the change is in force in memory), but
//! its operations stay at the head and are written again, before anything newer and with a
//! doubling back-off, until they land (writes are idempotent); `arena_bans_unstored` counts
//! them. Held operations and new ones together never exceed [`BAN_BATCH`]: while the head is
//! full, the queue fills and the API's bounded wait answers `503 not-stored`.
//!
//! # Archive backlog
//!
//! [`ArchiveBacklog`] tells the season folds (`crate::season_task`) the end time of the oldest
//! ended game whose archive row is not committed yet, over the shard buffers and the batch being
//! written or retried, so a season never turns final while one of its games waits for the
//! store.

use std::future::Future;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU8, AtomicU64, Ordering};
use std::time::{Duration, Instant};

use arena_core::codec::JournalRec;
use arena_core::ids::GameId;
use arena_store::{
    BanOp, CommitInfo, EndedGame, ErrorClass, RatedGame, RatedResult, RotationBegun,
    RotationFinished, StoreError, Writer,
};
use bytes::{Bytes, BytesMut};
use thiserror::Error;
use tokio::sync::{Notify, mpsc, oneshot};
use tokio::task::JoinHandle;
use tokio::time::{MissedTickBehavior, interval, sleep};

use crate::admission::Admission;
use crate::config::Config;
use crate::lobby::Perf;
use crate::registry::Registry;
use crate::rotate::{Rotation, RotationParams, ShardLink};
use crate::shard::{Ended, Shared};
use crate::store_metrics::StoreMetrics;
use crate::supervisor::Supervisor;
use crate::wire::{self, RatingSideView};

/// How often the shedder looks at `journal_age`.
const SHED_EVERY: Duration = Duration::from_millis(20);

/// What the driver needs from the store. [`Writer`] is the production implementation; the tests
/// use a double that can fail, hang or refuse single items on demand.
pub trait JournalStore: Send + 'static {
    /// [`Writer::write_batch`].
    fn write_batch<'a>(
        &'a mut self,
        records: &'a [JournalRec],
        ended: &'a [EndedGame],
    ) -> impl Future<Output = Result<CommitInfo, StoreError>> + Send + 'a;
    /// [`Writer::reopen`].
    fn reopen(&mut self) -> impl Future<Output = Result<(), StoreError>> + Send + '_;
    /// [`Writer::begin_rotation`].
    fn begin_rotation(
        &mut self,
    ) -> impl Future<Output = Result<RotationBegun, StoreError>> + Send + '_;
    /// [`Writer::finish_rotation`].
    fn finish_rotation(
        &mut self,
    ) -> impl Future<Output = Result<RotationFinished, StoreError>> + Send + '_;
    /// [`Writer::rotation_pending`].
    fn rotation_pending(&self) -> bool;
    /// [`Writer::write_bans`].
    fn write_bans<'a>(
        &'a mut self,
        ops: &'a [BanOp],
    ) -> impl Future<Output = Result<(), StoreError>> + Send + 'a;
}

impl JournalStore for Writer {
    fn write_batch<'a>(
        &'a mut self,
        records: &'a [JournalRec],
        ended: &'a [EndedGame],
    ) -> impl Future<Output = Result<CommitInfo, StoreError>> + Send + 'a {
        Writer::write_batch(self, records, ended)
    }

    fn reopen(&mut self) -> impl Future<Output = Result<(), StoreError>> + Send + '_ {
        Writer::reopen(self)
    }

    fn begin_rotation(
        &mut self,
    ) -> impl Future<Output = Result<RotationBegun, StoreError>> + Send + '_ {
        Writer::begin_rotation(self)
    }

    fn finish_rotation(
        &mut self,
    ) -> impl Future<Output = Result<RotationFinished, StoreError>> + Send + '_ {
        Writer::finish_rotation(self)
    }

    fn rotation_pending(&self) -> bool {
        Writer::rotation_pending(self)
    }

    fn write_bans<'a>(
        &'a mut self,
        ops: &'a [BanOp],
    ) -> impl Future<Output = Result<(), StoreError>> + Send + 'a {
        Writer::write_bans(self, ops)
    }
}

/// Most queued ban writes waiting for the driver; a caller beyond it waits for room.
pub const BAN_QUEUE: usize = 64;
/// Most ban writes in one transaction.
pub const BAN_BATCH: usize = 64;

/// One deny-list change for the store; `done` gets `true` once it committed, `false` if the
/// write failed (nothing of it is stored). A dropped `done` means the driver stopped first.
pub struct BanWrite {
    pub op: BanOp,
    pub done: oneshot::Sender<bool>,
}

/// The admin API's end of the deny-list queue.
pub type BanQueue = mpsc::Sender<BanWrite>;

/// A deny-list queue: the sender for the admin API, the receiver for [`DriverDeps::bans`].
pub fn ban_queue() -> (BanQueue, mpsc::Receiver<BanWrite>) {
    mpsc::channel(BAN_QUEUE)
}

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
    pub rotation_escalate_after: u32,
    /// Most journal records one transaction writes.
    pub max_batch_records: usize,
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
            rotation_escalate_after: j.rotation_escalate_after,
            max_batch_records: j.max_batch_records,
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
    /// The players' sockets, for the rating push.
    pub registry: Arc<Registry>,
    /// Updated around every take and commit of ended games.
    pub backlog: Arc<ArchiveBacklog>,
    /// Deny-list writes of the admin API ([`ban_queue`]).
    pub bans: mpsc::Receiver<BanWrite>,
}

/// The ended games not archived yet, as the season folds see them: the shards' buffers plus
/// the batch the driver took (see the module docs). Reading never blocks the driver.
pub struct ArchiveBacklog {
    shards: Vec<Arc<Shared>>,
    /// Bumped before the driver takes the buffers and again once it recorded what it took (odd
    /// while taking): a read that sees it move cannot trust what it read.
    takes: AtomicU64,
    /// The earliest `end_ms` of the ended games in the taken batch; `u64::MAX` when none.
    in_flight_end_ms: AtomicU64,
}

impl ArchiveBacklog {
    pub fn new(shards: Vec<Arc<Shared>>) -> Self {
        Self {
            shards,
            takes: AtomicU64::new(0),
            in_flight_end_ms: AtomicU64::new(u64::MAX),
        }
    }

    /// The end time of the oldest ended game whose archive row is not committed yet; `None`
    /// when there is none. `Some(0)` when a take ran during the read (unknown: assume the
    /// worst, the caller asks again later).
    pub fn oldest_end_ms(&self) -> Option<u64> {
        let before = self.takes.load(Ordering::SeqCst);
        if before % 2 == 1 {
            return Some(0);
        }
        let in_flight = self.in_flight_end_ms.load(Ordering::SeqCst);
        let buffered = self
            .shards
            .iter()
            .filter_map(|s| s.journal.oldest_end_ms())
            .min();
        if self.takes.load(Ordering::SeqCst) != before {
            return Some(0);
        }
        let oldest = buffered.map_or(in_flight, |b| b.min(in_flight));
        (oldest != u64::MAX).then_some(oldest)
    }

    pub(crate) fn begin_take(&self) {
        self.takes.fetch_add(1, Ordering::SeqCst);
    }

    /// The take is done: `end_ms` is the oldest ended game it holds, if any.
    pub(crate) fn end_take(&self, end_ms: Option<u64>) {
        if let Some(end_ms) = end_ms {
            self.in_flight_end_ms.fetch_min(end_ms, Ordering::SeqCst);
        }
        self.takes.fetch_add(1, Ordering::SeqCst);
    }

    /// The taken batch is committed: its games are archived.
    pub(crate) fn archived(&self) {
        self.in_flight_end_ms.store(u64::MAX, Ordering::SeqCst);
    }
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
pub struct DriverExit<S = Writer> {
    pub writer: S,
    /// Journal records and ended games that could not be written before the final flush gave up,
    /// including whatever still sat in the shard buffers (0 on a clean stop).
    pub lost_records: usize,
}

/// A running driver.
pub struct DriverHandle<S = Writer> {
    stop: Option<oneshot::Sender<()>>,
    join: JoinHandle<Result<DriverExit<S>, DriverError>>,
    shedder: JoinHandle<()>,
    rotation: Arc<AtomicBool>,
}

impl<S> DriverHandle<S> {
    /// Allows journal rotation (off until recovery has been archived, `startup`) and the
    /// shedder's readiness verdict.
    pub fn enable_rotation(&self) {
        self.rotation.store(true, Ordering::Release);
    }

    /// Final flush of every buffer (retrying until `final_flush_timeout`), then returns the
    /// writer. The deadline is checked between attempts: a store call that never returns is
    /// only ended by the process manager's stop timeout.
    pub async fn stop(mut self) -> Result<DriverExit<S>, DriverError> {
        if let Some(stop) = self.stop.take() {
            let _ = stop.send(());
        }
        let exit = self.join.await.map_err(|_| DriverError::Panicked);
        self.shedder.abort();
        exit?
    }
}

/// Spawns the driver on the current runtime.
pub fn spawn<S: JournalStore>(writer: S, cfg: DriverConfig, deps: DriverDeps) -> DriverHandle<S> {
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
        live: Arc::clone(&rotation),
        games_on: false,
        sockets_on: false,
        hung_on: false,
        down_on: false,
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

/// The store is failing: shed new games and new sockets.
const REQ_SHED: u8 = 1;
/// The rotation keeps failing: shed new games only.
const REQ_SHED_GAMES: u8 = 2;
/// The store has been failing for longer than the readiness grace: `/readyz` 503.
const REQ_DOWN: u8 = 4;

/// What the driver tells the shedder.
struct DriverShared {
    epoch: Instant,
    /// When the oldest record of the batch being written or retried was appended, as
    /// milliseconds since `epoch` plus one; 0 when no batch is in flight.
    in_flight_since_ms: AtomicU64,
    /// Records in the batch in flight.
    in_flight_records: AtomicU64,
    /// What the driver asks the shedder to apply (`REQ_*` bits). The shedder is the only task
    /// that writes the admission flags, so a request and the age rule can never undo each
    /// other.
    request: AtomicU8,
}

impl Default for DriverShared {
    fn default() -> Self {
        // The epoch lies in the past: a record appended before the driver started (the
        // recovery's snapshots) still has an age instead of being clamped to zero.
        let now = Instant::now();
        Self {
            epoch: now.checked_sub(Duration::from_secs(3_600)).unwrap_or(now),
            in_flight_since_ms: AtomicU64::new(0),
            in_flight_records: AtomicU64::new(0),
            request: AtomicU8::new(0),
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

    fn request(&self, bit: u8, on: bool) {
        if on {
            self.request.fetch_or(bit, Ordering::AcqRel);
        } else {
            self.request.fetch_and(!bit, Ordering::AcqRel);
        }
    }

    fn requested(&self, bit: u8) -> bool {
        self.request.load(Ordering::Acquire) & bit != 0
    }
}

/// Evaluates `journal_age` and the driver's requests, and sets the admission flags (see the
/// module docs).
struct Shedder {
    cfg: DriverConfig,
    shards: Vec<ShardLink>,
    admission: Arc<Admission>,
    metrics: Arc<StoreMetrics>,
    shared: Arc<DriverShared>,
    /// Recovery is complete (`DriverHandle::enable_rotation`): before that `/readyz` belongs to
    /// the start-up code.
    live: Arc<AtomicBool>,
    games_on: bool,
    sockets_on: bool,
    /// `journal_age` is above `not_ready_after`.
    hung_on: bool,
    /// The shedder has set `unready` (and is the one to clear it).
    down_on: bool,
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
        self.hung_on = hysteresis(age, self.cfg.not_ready_after, self.hung_on);
        let failing = self.shared.requested(REQ_SHED);
        let games = failing || self.games_on || self.shared.requested(REQ_SHED_GAMES);
        let sockets = failing || self.sockets_on;
        apply_shedding(&self.admission, m, games, sockets);
        let down =
            self.live.load(Ordering::Acquire) && (self.hung_on || self.shared.requested(REQ_DOWN));
        if down != self.down_on {
            self.down_on = down;
            if down {
                tracing::error!(
                    journal_age_ms = u64::try_from(age.as_millis()).unwrap_or(u64::MAX),
                    "the store is not keeping up (a failing or hung write): marking the server \
                     not ready (games continue in memory)"
                );
            } else {
                tracing::info!("the store is writing again: the server is ready");
            }
            self.admission.set_unready(down);
            m.store_down.store(u64::from(down), Ordering::Relaxed);
        }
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

impl Prepared {
    /// Items (records and ended games) not written yet.
    fn unwritten(&self) -> usize {
        (self.records.len() - self.records_done) + (self.ended.len() - self.ended_done)
    }
}

/// What one look at the buffers produced.
struct Taken {
    batch: Option<Prepared>,
    /// The cap was reached and records remain: take again at once.
    more: bool,
}

/// How a write step ended.
enum Write {
    /// Written (or nothing to write); `more` when a capped take left records behind.
    Done { more: bool },
    /// The batch failed and is held for a retry (the error policy ran).
    Failed,
}

struct Driver<S: JournalStore> {
    writer: S,
    cfg: DriverConfig,
    deps: DriverDeps,
    rotation: Rotation,
    held: Option<Prepared>,
    failures: u32,
    failing_since: Option<Instant>,
    backoff: Duration,
    marked_unready: bool,
    rotation_escalated: bool,
    shared: Arc<DriverShared>,
    /// Ban operations whose write failed, in order: written again before newer ones.
    unstored: Vec<BanOp>,
    /// When the unstored bans may be written again, and the next wait after that.
    ban_retry_at: Option<Instant>,
    ban_backoff: Duration,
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
        names: e.names,
    }
}

/// The `rating` frame of one archived rated game; `None` for a perf code no time control has.
fn rating_frame(game: &RatedGame) -> Option<Bytes> {
    let gid = GameId::new(game.game_id)?.encode();
    let perf = Perf::from_code(game.perf)?.name();
    let sides = match game.result {
        RatedResult::Applied(sides) => Some([0, 1].map(|i| RatingSideView {
            user: game.users[i],
            before: sides[i].before,
            after: sides[i].after,
            rd: sides[i].rd,
            delta: sides[i].delta,
        })),
        RatedResult::Failed => None,
    };
    let mut buf = BytesMut::new();
    wire::write_rating(&mut buf, &gid, perf, sides.as_ref());
    Some(buf.freeze())
}

/// Offers each game's `rating` frame, encoded once, to every socket of both players.
fn push_ratings(registry: &Registry, ratings: &[RatedGame]) {
    for game in ratings {
        let Some(frame) = rating_frame(game) else {
            tracing::warn!(
                game_id = game.game_id,
                perf = game.perf,
                "rated game with an unknown perf code; no rating push"
            );
            continue;
        };
        let [white, black] = game.users;
        let mut conns = registry.conns_of(white);
        if black != white {
            conns.extend(registry.conns_of(black));
        }
        for conn in conns {
            let _ = registry.try_send(conn, &frame);
        }
    }
}

impl<S: JournalStore> Driver<S> {
    fn new(
        writer: S,
        cfg: DriverConfig,
        deps: DriverDeps,
        shared: Arc<DriverShared>,
        enabled: Arc<AtomicBool>,
    ) -> Self {
        let rotation = Rotation::new(
            writer.rotation_pending(),
            RotationParams {
                period: cfg.rotation_period,
                spread: cfg.rotation_spread,
                step: cfg.rotation_step,
                escalate_after: cfg.rotation_escalate_after,
            },
            enabled,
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
            rotation_escalated: false,
            shared,
            unstored: Vec::new(),
            ban_retry_at: None,
            ban_backoff: Duration::ZERO,
        }
    }

    async fn run(mut self, mut stop: oneshot::Receiver<()>) -> Result<DriverExit<S>, DriverError> {
        let mut tick = interval(self.cfg.tick);
        tick.set_missed_tick_behavior(MissedTickBehavior::Delay);
        let wake = Arc::clone(&self.deps.flush_wake);
        'run: loop {
            tokio::select! {
                _ = tick.tick() => {}
                () = wake.notified() => {}
                _ = &mut stop => break,
            }
            // A capped take leaves records behind (a backlog after an outage): keep writing
            // slices until it is gone, yielding between them and watching for the stop.
            while self.step().await? {
                if !matches!(stop.try_recv(), Err(oneshot::error::TryRecvError::Empty)) {
                    break 'run;
                }
                tokio::task::yield_now().await;
            }
            self.write_bans().await;
        }
        // One last attempt for the bans still unstored, whatever the back-off.
        self.ban_retry_at = None;
        self.write_bans().await;
        if !self.unstored.is_empty() {
            tracing::error!(
                bans = self.unstored.len(),
                "ban changes could not be stored before the stop: a restart undoes them, repeat \
                 the API calls"
            );
        }
        Ok(self.final_flush().await)
    }

    /// Writes the unstored ban operations and the queued ones (at most [`BAN_BATCH`] together)
    /// in one transaction and answers the queued callers. A failure keeps every operation for
    /// the next attempt, after the back-off.
    async fn write_bans(&mut self) {
        let now = Instant::now();
        if self.ban_retry_at.is_some_and(|at| now < at) {
            return;
        }
        let mut writes = Vec::new();
        while self.unstored.len() + writes.len() < BAN_BATCH {
            match self.deps.bans.try_recv() {
                Ok(write) => writes.push(write),
                Err(_) => break,
            }
        }
        if self.unstored.is_empty() && writes.is_empty() {
            return;
        }
        let mut ops = std::mem::take(&mut self.unstored);
        ops.extend(writes.iter().map(|w| w.op));
        let committed = match self.writer.write_bans(&ops).await {
            Ok(()) => {
                self.ban_retry_at = None;
                self.ban_backoff = Duration::ZERO;
                true
            }
            Err(error) => {
                tracing::warn!(
                    %error,
                    bans = ops.len(),
                    "deny-list write failed; in force in memory, written again after a back-off"
                );
                self.ban_backoff = (self.ban_backoff * 2)
                    .max(self.cfg.backoff_initial)
                    .min(self.cfg.backoff_cap);
                self.ban_retry_at = Some(Instant::now() + self.ban_backoff);
                self.unstored = ops;
                false
            }
        };
        self.deps
            .metrics
            .bans_unstored
            .store(self.unstored.len() as u64, Ordering::Relaxed);
        for write in writes {
            let _ = write.done.send(committed);
        }
    }

    /// One iteration: write what the shards produced, advance the rotation. Returns whether
    /// more records are waiting than one transaction may carry.
    async fn step(&mut self) -> Result<bool, DriverError> {
        match self.write_pending().await? {
            Write::Done { more } => {
                self.rotate().await?;
                Ok(more)
            }
            Write::Failed => Ok(false),
        }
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
        if let Err(error) = result {
            return Err(self.fatal(error, "rotation"));
        }
        let escalated = self.rotation.escalated();
        if escalated != self.rotation_escalated {
            self.rotation_escalated = escalated;
            self.shared.request(REQ_SHED_GAMES, escalated);
            if escalated {
                tracing::error!(
                    failures = self.rotation.failures(),
                    "journal rotation has failed repeatedly: shedding new games until it \
                     succeeds (running games are not affected)"
                );
            } else {
                tracing::info!("journal rotation works again; new games are accepted");
            }
        }
        Ok(())
    }

    /// Takes every shard's buffer (when no failed batch is waiting) and writes it.
    async fn write_pending(&mut self) -> Result<Write, DriverError> {
        let mut more = false;
        if self.held.is_none() {
            let taken = self.take_all();
            self.held = taken.batch;
            more = taken.more;
        }
        let Some(mut batch) = self.held.take() else {
            return Ok(Write::Done { more: false });
        };
        self.shared.publish(Some(&batch));
        match self.write_prepared(&mut batch).await {
            Ok(()) => {
                for &(shard, mark) in &batch.marks {
                    self.deps.shards[shard].shared.journal.commit(mark);
                }
                self.deps.backlog.archived();
                self.shared.publish(None);
                self.recovered();
                Ok(Write::Done { more })
            }
            Err(error) => {
                self.held = Some(batch);
                self.on_error(error, "journal batch").await?;
                Ok(Write::Failed)
            }
        }
    }

    fn take_all(&self) -> Taken {
        self.deps.backlog.begin_take();
        let taken = self.take_shards();
        self.deps.backlog.end_take(
            taken
                .batch
                .as_ref()
                .and_then(|b| b.ended.iter().map(|e| e.end_ms).min()),
        );
        taken
    }

    fn take_shards(&self) -> Taken {
        let mut prepared = Prepared {
            records: Vec::new(),
            ended: Vec::new(),
            marks: Vec::new(),
            oldest: None,
            isolate: false,
            records_done: 0,
            ended_done: 0,
        };
        let mut left = self.cfg.max_batch_records.max(1);
        for (index, link) in self.deps.shards.iter().enumerate() {
            if left == 0 {
                break;
            }
            let mut batch = link.shared.journal.take_up_to(left);
            if batch.records.is_empty() && batch.ended.is_empty() {
                continue;
            }
            left = left.saturating_sub(batch.records.len());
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
        let more = left == 0
            && self
                .deps
                .shards
                .iter()
                .any(|link| link.shared.journal.pending_since().0 > 0);
        Taken {
            batch: (!prepared.marks.is_empty()).then_some(prepared),
            more,
        }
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
                self.unstorable(game_id, !ended.is_empty());
                Ok(())
            }
            Err(error) => Err(error),
        }
    }

    fn book(&mut self, info: &CommitInfo) {
        self.deps.metrics.committed(info);
        push_ratings(&self.deps.registry, &info.ratings);
        for q in &info.quarantined {
            tracing::error!(
                game_id = q.game_id,
                reason = %q.reason,
                ended_game = q.ended,
                "item quarantined: it can never be stored; the game's end is still released"
            );
            self.unstorable(q.game_id, q.ended);
        }
        if info.rating_failures > 0 {
            tracing::warn!(
                games = info.rating_failures,
                "rating update refused for archived games"
            );
        }
    }

    /// An item was set aside. A journal record (a live game's snapshot among them) that is
    /// never stored fails the rotation pass in flight: confirming it would drop the old table,
    /// which may hold the game's only copy.
    fn unstorable(&mut self, game_id: u64, ended: bool) {
        if !ended {
            self.rotation
                .unstorable_record(game_id, &self.deps.metrics, Instant::now());
        }
    }

    fn fatal(&self, error: StoreError, what: &'static str) -> DriverError {
        tracing::error!(%error, what, "fatal store error");
        self.deps.admission.set_unready(true);
        DriverError::Fatal(error)
    }

    /// Applies the error policy to a failed store call of the journal write.
    async fn on_error(&mut self, error: StoreError, what: &'static str) -> Result<(), DriverError> {
        if error.class() != ErrorClass::Retriable {
            return Err(self.fatal(error, what));
        }
        let m = &self.deps.metrics;
        m.commit_failures_total.fetch_add(1, Ordering::Relaxed);
        self.failures = self.failures.saturating_add(1);
        m.consecutive_failures
            .store(u64::from(self.failures), Ordering::Relaxed);
        let now = Instant::now();
        let since = *self.failing_since.get_or_insert(now);
        tracing::warn!(%error, what, failures = self.failures, "store call failed, will retry");
        self.shared.request(REQ_SHED, true);
        if now.saturating_duration_since(since) >= self.cfg.not_ready_after && !self.marked_unready
        {
            tracing::error!(
                failing_s = now.saturating_duration_since(since).as_secs(),
                "the store has been failing continuously (games continue in memory)"
            );
            self.marked_unready = true;
            self.shared.request(REQ_DOWN, true);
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
            self.shared.request(REQ_SHED, false);
            tracing::info!(
                failed_s = since.elapsed().as_secs(),
                "the store recovered; shedding and readiness clear"
            );
        }
        if self.marked_unready {
            self.marked_unready = false;
            self.shared.request(REQ_DOWN, false);
        }
    }

    /// Writes everything the shards still hold; keeps trying until `final_flush_timeout`.
    /// Whatever it could not write, including ended games and records still in the shard
    /// buffers, is counted as lost.
    async fn final_flush(mut self) -> DriverExit<S> {
        let deadline = Instant::now() + self.cfg.final_flush_timeout;
        let mut lost = 0;
        loop {
            if self.held.is_none() {
                self.held = self.take_all().batch;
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
                    self.deps.backlog.archived();
                    self.shared.publish(None);
                    self.recovered();
                }
                Err(error) => {
                    let retriable = error.class() == ErrorClass::Retriable;
                    if !retriable || Instant::now() >= deadline {
                        let unwritten = batch.unwritten();
                        let untaken: usize = self
                            .deps
                            .shards
                            .iter()
                            .map(|link| link.shared.journal.pending_since().0)
                            .sum();
                        lost = unwritten + untaken;
                        tracing::error!(
                            %error,
                            lost,
                            unwritten,
                            untaken,
                            "final journal flush failed; the records are lost"
                        );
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
    use arena_core::codec::{CreateRec, MoveRec, Outcome, Status};
    use tokio::sync::mpsc;

    use super::*;
    use crate::config::Limits;
    use crate::shard::Shared;
    use crate::store_double::{Double, Mode, Script};
    use crate::store_metrics::StoreMetrics;
    use arena_store::CheckpointStats;

    #[test]
    fn shedding_turns_on_above_and_off_below_half() {
        let t = Duration::from_millis(250);
        assert!(!hysteresis(Duration::from_millis(250), t, false));
        assert!(hysteresis(Duration::from_millis(251), t, false));
        assert!(hysteresis(Duration::from_millis(200), t, true));
        assert!(hysteresis(Duration::from_millis(125), t, true));
        assert!(!hysteresis(Duration::from_millis(124), t, true));
    }

    fn cfg() -> DriverConfig {
        DriverConfig {
            tick: Duration::from_millis(5),
            shed_games_age: Duration::from_millis(50),
            shed_sockets_age: Duration::from_millis(150),
            not_ready_after: Duration::from_millis(300),
            reopen_after_failures: 3,
            backoff_initial: Duration::from_millis(5),
            backoff_cap: Duration::from_millis(20),
            final_flush_timeout: Duration::from_millis(200),
            rotation_period: Duration::from_millis(40),
            rotation_spread: Duration::from_millis(10),
            rotation_step: Duration::from_millis(5),
            rotation_escalate_after: 1_000,
            max_batch_records: 10,
        }
    }

    struct Rig {
        shared: Arc<Shared>,
        admission: Arc<Admission>,
        metrics: Arc<StoreMetrics>,
        script: Script,
        registry: Arc<Registry>,
        backlog: Arc<ArchiveBacklog>,
    }

    #[test]
    fn the_archive_backlog_is_unknown_during_a_take_and_clears_on_commit() {
        let backlog = ArchiveBacklog::new(Vec::new());
        assert_eq!(backlog.oldest_end_ms(), None);
        backlog.begin_take();
        assert_eq!(backlog.oldest_end_ms(), Some(0), "taking: assume the worst");
        backlog.end_take(Some(7));
        assert_eq!(backlog.oldest_end_ms(), Some(7));
        backlog.begin_take();
        backlog.end_take(None);
        assert_eq!(backlog.oldest_end_ms(), Some(7), "still in flight");
        backlog.archived();
        assert_eq!(backlog.oldest_end_ms(), None);
    }

    impl Rig {
        fn new() -> Self {
            let shared = Shared::new();
            Self {
                backlog: Arc::new(ArchiveBacklog::new(vec![Arc::clone(&shared)])),
                shared,
                admission: Admission::new(&Limits::default()),
                metrics: StoreMetrics::new(Arc::new(CheckpointStats::default())),
                script: Script::default(),
                registry: Arc::new(Registry::new(1, 16, 1 << 20, 4)),
            }
        }

        fn start(&self, cfg: DriverConfig, rotation_pending: bool) -> DriverHandle<Double> {
            self.start_with_bans(cfg, rotation_pending, ban_queue().1)
        }

        fn start_with_bans(
            &self,
            cfg: DriverConfig,
            rotation_pending: bool,
            bans: mpsc::Receiver<BanWrite>,
        ) -> DriverHandle<Double> {
            let (tx, _) = mpsc::channel(16);
            spawn(
                self.script.store(rotation_pending),
                cfg,
                DriverDeps {
                    shards: vec![ShardLink {
                        tx,
                        shared: Arc::clone(&self.shared),
                    }],
                    admission: Arc::clone(&self.admission),
                    metrics: Arc::clone(&self.metrics),
                    flush_wake: Arc::new(Notify::new()),
                    supervisor: Supervisor::detached(),
                    registry: Arc::clone(&self.registry),
                    backlog: Arc::clone(&self.backlog),
                    bans,
                },
            )
        }

        fn push_moves(&self, game: u64, count: u32) {
            let mut records: Vec<JournalRec> = (0..count)
                .map(|ply| {
                    JournalRec::Move(MoveRec {
                        game_id: game,
                        ply,
                        packed_move: 0,
                        clk_after_cs: 0,
                        recv_ms: 0,
                    })
                })
                .collect();
            self.shared.journal.append(&mut records, &mut Vec::new());
        }

        fn push_end(&self, game: u64) {
            self.push_ended(game, false);
        }

        /// An ended game of users 1 (white) and 2 (black).
        fn push_ended(&self, game: u64, rated: bool) {
            let header = CreateRec {
                game_id: game,
                white: 1,
                black: 2,
                initial_cs: 100,
                increment_cs: 0,
                rated,
                perf: 1,
                start_ms: 0,
                flags: 0,
                source_id: 0,
            };
            let ended = Ended {
                header,
                status: Status::Mate,
                outcome: Outcome::White,
                end_ms: 1,
                moves: Vec::new(),
                clk_cs: Vec::new(),
                rating_hints: [0, 0],
                names: Some(["one".into(), "two".into()]),
            };
            self.shared
                .journal
                .append(&mut Vec::new(), &mut vec![ended]);
        }

        async fn until(&self, what: &str, mut ready: impl FnMut() -> bool) {
            let deadline = Instant::now() + Duration::from_secs(5);
            while !ready() {
                assert!(Instant::now() < deadline, "timed out: {what}");
                sleep(Duration::from_millis(5)).await;
            }
        }
    }

    #[tokio::test]
    async fn a_write_that_never_returns_makes_the_server_unready_after_the_grace() {
        let rig = Rig::new();
        rig.script.writes(Mode::Hang);
        let handle = rig.start(cfg(), false);
        handle.enable_rotation();
        rig.push_moves(1, 3);
        rig.until("games shed", || rig.admission.is_shedding_games())
            .await;
        assert!(rig.admission.is_ready(), "not before the grace");
        rig.until("unready", || rig.admission.is_unready()).await;
        assert_eq!(rig.metrics.store_down.load(Ordering::Relaxed), 1);
        assert!(rig.admission.is_shedding(), "sockets are shed as well");
    }

    #[tokio::test]
    async fn ban_writes_are_answered_after_their_commit_and_a_failure_is_reported() {
        let rig = Rig::new();
        let (queue, bans) = ban_queue();
        let handle = rig.start_with_bans(cfg(), false, bans);
        let ban = |op: BanOp| {
            let (done, answer) = oneshot::channel();
            (BanWrite { op, done }, answer)
        };
        let set = BanOp::Set {
            user: 7,
            until_ms: u64::MAX,
            created_ms: 1,
        };
        let (first, first_done) = ban(set);
        let (second, second_done) = ban(BanOp::Lift { user: 8 });
        queue.send(first).await.unwrap();
        queue.send(second).await.unwrap();
        assert_eq!((first_done.await, second_done.await), (Ok(true), Ok(true)));
        let written: Vec<BanOp> = rig.script.0.bans.lock().unwrap().concat();
        assert_eq!(written, vec![set, BanOp::Lift { user: 8 }]);

        // A failing store answers `false`, is not a journal failure, and the operation stays
        // at the head: it is written again, before newer ones, once the store works.
        let calls = rig.script.0.bans.lock().unwrap().len();
        rig.script.writes(Mode::Busy);
        let (third, third_done) = ban(BanOp::Lift { user: 7 });
        queue.send(third).await.unwrap();
        assert_eq!(third_done.await, Ok(false));
        assert_eq!(rig.metrics.commit_failures_total.load(Ordering::Relaxed), 0);
        assert_eq!(rig.script.0.bans.lock().unwrap().len(), calls);
        assert_eq!(rig.metrics.bans_unstored.load(Ordering::Relaxed), 1);
        rig.script.writes(Mode::Ok);
        let (fourth, fourth_done) = ban(BanOp::Lift { user: 8 });
        queue.send(fourth).await.unwrap();
        assert_eq!(fourth_done.await, Ok(true));
        let after: Vec<BanOp> = rig.script.0.bans.lock().unwrap()[calls..].concat();
        assert_eq!(
            after,
            vec![BanOp::Lift { user: 7 }, BanOp::Lift { user: 8 }],
            "the failed write lands first"
        );
        assert_eq!(rig.metrics.bans_unstored.load(Ordering::Relaxed), 0);

        // Retried on its own as well, without a newer write to carry it.
        rig.script.writes(Mode::Busy);
        let (fifth, fifth_done) = ban(BanOp::Lift { user: 9 });
        queue.send(fifth).await.unwrap();
        assert_eq!(fifth_done.await, Ok(false));
        rig.script.writes(Mode::Ok);
        rig.until("retried", || {
            rig.metrics.bans_unstored.load(Ordering::Relaxed) == 0
        })
        .await;
        assert_eq!(
            rig.script.0.bans.lock().unwrap().last(),
            Some(&vec![BanOp::Lift { user: 9 }])
        );

        // A stopped driver drops what is still queued: the caller sees the channel closed.
        handle.stop().await.unwrap();
        let (late, late_done) = ban(set);
        assert!(queue.send(late).await.is_err() || late_done.await.is_err());
    }

    #[test]
    fn the_shedder_clears_unready_when_the_age_falls_and_leaves_start_up_alone() {
        let admission = Admission::new(&Limits::default());
        let metrics = StoreMetrics::new(Arc::new(CheckpointStats::default()));
        let shared = Arc::new(DriverShared::default());
        let live = Arc::new(AtomicBool::new(false));
        let mut shedder = Shedder {
            cfg: cfg(),
            shards: Vec::new(),
            admission: Arc::clone(&admission),
            metrics,
            shared: Arc::clone(&shared),
            live: Arc::clone(&live),
            games_on: false,
            sockets_on: false,
            hung_on: false,
            down_on: false,
        };
        // Start-up owns /readyz until recovery is complete.
        admission.set_unready(true);
        let old = Instant::now() - Duration::from_secs(1);
        let stuck = Prepared {
            records: Vec::new(),
            ended: Vec::new(),
            marks: Vec::new(),
            oldest: Some(old),
            isolate: false,
            records_done: 0,
            ended_done: 0,
        };
        shared.publish(Some(&stuck));
        shedder.evaluate();
        assert!(admission.is_unready() && !shedder.down_on);
        admission.set_unready(false);
        live.store(true, Ordering::Release);
        shedder.evaluate();
        assert!(
            admission.is_unready(),
            "a 1 s old write is above the 300 ms grace"
        );
        shared.publish(None);
        shedder.evaluate();
        assert!(!admission.is_unready(), "cleared once nothing is waiting");
        assert!(!admission.is_shedding_games());
    }

    #[tokio::test]
    async fn a_failing_rotation_alarms_but_does_not_shed_while_writes_succeed() {
        let rig = Rig::new();
        rig.script.begin(Mode::Busy);
        let handle = rig.start(cfg(), true);
        handle.enable_rotation();
        let until = Instant::now() + Duration::from_millis(1_500);
        let mut written = 0;
        while Instant::now() < until {
            rig.push_moves(1, 2);
            written += 2;
            assert!(!rig.admission.is_shedding_games(), "no shedding flap");
            assert!(!rig.admission.is_shedding());
            assert!(!rig.admission.is_unready());
            sleep(Duration::from_millis(10)).await;
        }
        let failures = rig.metrics.rotation_failures_total.load(Ordering::Relaxed);
        assert!(failures >= 2, "rotation failures counted: {failures}");
        assert!(
            rig.metrics
                .rotation_consecutive_failures
                .load(Ordering::Relaxed)
                >= 2
        );
        assert_eq!(rig.metrics.commit_failures_total.load(Ordering::Relaxed), 0);
        rig.until("written", || rig.shared.journal.committed() == written)
            .await;
    }

    #[tokio::test]
    async fn a_rotation_that_keeps_failing_sheds_new_games_only() {
        let rig = Rig::new();
        rig.script.begin(Mode::Busy);
        let mut config = cfg();
        config.rotation_escalate_after = 2;
        let handle = rig.start(config, true);
        handle.enable_rotation();
        rig.until("games shed", || rig.admission.is_shedding_games())
            .await;
        rig.push_moves(1, 1);
        sleep(Duration::from_millis(100)).await;
        assert!(!rig.admission.is_shedding(), "sockets are not shed");
        assert!(!rig.admission.is_unready());
    }

    #[tokio::test]
    async fn a_backlog_is_written_in_slices_of_at_most_the_cap() {
        let rig = Rig::new();
        rig.push_moves(1, 35);
        let handle = rig.start(cfg(), false);
        rig.until("all written", || rig.shared.journal.committed() == 35)
            .await;
        let batches = rig.script.batches();
        assert!(
            batches.iter().all(|&(records, _)| records <= 10),
            "{batches:?}"
        );
        assert_eq!(batches.iter().map(|b| b.0).sum::<usize>(), 35);
        assert_eq!(batches.len(), 4, "10 + 10 + 10 + 5");
        let exit = handle.stop().await.unwrap();
        assert_eq!(exit.lost_records, 0);
    }

    #[tokio::test]
    async fn a_poison_refusal_of_a_batch_is_written_item_by_item() {
        let rig = Rig::new();
        rig.script.poison(99);
        rig.push_moves(1, 2);
        rig.push_moves(99, 1);
        rig.push_moves(2, 2);
        rig.push_end(99);
        rig.push_end(3);
        let handle = rig.start(cfg(), false);
        rig.until("all committed", || rig.shared.journal.committed() == 5)
            .await;
        let m = &rig.metrics;
        assert_eq!(
            m.quarantined_total.load(Ordering::Relaxed),
            2,
            "a record and a game"
        );
        assert_eq!(m.quarantined_games_total.load(Ordering::Relaxed), 1);
        let batches = rig.script.batches();
        assert_eq!(
            batches.iter().map(|b| b.0).sum::<usize>(),
            4,
            "the bad record is out"
        );
        assert_eq!(
            batches.iter().map(|b| b.1).sum::<usize>(),
            1,
            "one game archived"
        );
        assert!(
            batches.iter().all(|&(r, e)| r + e == 1),
            "single items: {batches:?}"
        );
        assert_eq!(m.commit_failures_total.load(Ordering::Relaxed), 0);
        assert!(!rig.admission.is_shedding_games());
        handle.stop().await.unwrap();
    }

    #[tokio::test]
    async fn a_rating_frame_reaches_every_socket_of_both_players_only_after_the_commit() {
        let rig = Rig::new();
        let mut white = [rig.registry.register(1), rig.registry.register(1)];
        let mut black = rig.registry.register(2);
        let mut other = rig.registry.register(3);
        rig.script.writes(Mode::Busy);
        rig.push_ended(10, true);
        rig.push_ended(11, false);
        rig.push_ended(12, true);
        assert_eq!(rig.backlog.oldest_end_ms(), Some(1), "buffered");
        let handle = rig.start(cfg(), false);
        rig.until("a failed write", || {
            rig.script.0.write_calls.load(Ordering::SeqCst) >= 2
        })
        .await;
        assert_eq!(rig.backlog.oldest_end_ms(), Some(1), "held for a retry");
        for socket in white.iter_mut().chain([&mut black, &mut other]) {
            assert!(socket.rx.try_recv().is_err(), "nothing before the commit");
        }
        rig.script.writes(Mode::Ok);
        rig.until("archived", || {
            rig.script.batches().iter().map(|b| b.1).sum::<usize>() == 3
        })
        .await;
        rig.until("no backlog", || rig.backlog.oldest_end_ms().is_none())
            .await;
        let games = |socket: &mut crate::registry::Registration| {
            let mut games = Vec::new();
            while let Ok(frame) = socket.rx.try_recv() {
                let v: serde_json::Value = serde_json::from_slice(&frame).unwrap();
                assert_eq!(
                    (v["t"].as_str(), v["d"]["st"].as_str()),
                    (Some("rating"), Some("applied"))
                );
                assert_eq!(
                    (v["d"]["w"]["u"].as_str(), v["d"]["b"]["delta"].as_i64()),
                    (Some("1"), Some(-8))
                );
                assert_eq!(v["d"]["perf"], Perf::from_code(1).unwrap().name());
                games.push(v["d"]["g"].as_str().unwrap().to_owned());
            }
            games
        };
        let want: Vec<String> = [10, 12]
            .map(|g| String::from_utf8(GameId::new(g).unwrap().encode().to_vec()).unwrap())
            .into();
        for socket in white.iter_mut().chain([&mut black]) {
            assert_eq!(
                games(socket),
                want,
                "one frame per rated game, none for the casual one"
            );
        }
        assert!(games(&mut other).is_empty(), "nobody else gets it");
        handle.stop().await.unwrap();
    }

    #[tokio::test]
    async fn a_fatal_store_error_ends_the_driver() {
        let rig = Rig::new();
        rig.script.writes(Mode::Fatal);
        rig.push_moves(1, 1);
        let handle = rig.start(cfg(), false);
        rig.until("unready", || rig.admission.is_unready()).await;
        assert!(matches!(
            handle.stop().await,
            Err(DriverError::Fatal(StoreError::Corrupt(_)))
        ));
    }

    #[tokio::test]
    async fn the_final_flush_counts_ended_games_and_untaken_records_as_lost() {
        let rig = Rig::new();
        rig.script.writes(Mode::Busy);
        rig.push_moves(1, 25);
        rig.push_end(1);
        rig.push_end(2);
        let handle = rig.start(cfg(), false);
        rig.until("a write was tried", || {
            rig.script.0.write_calls.load(Ordering::SeqCst) >= 1
        })
        .await;
        let exit = handle.stop().await.unwrap();
        // 10 records held in the failed slice, 15 records and 2 ended games never taken.
        assert_eq!(exit.lost_records, 27);
    }

    #[tokio::test]
    async fn a_final_flush_that_succeeds_loses_nothing_after_an_outage() {
        let rig = Rig::new();
        rig.script.writes(Mode::Busy);
        rig.push_moves(1, 12);
        rig.push_end(1);
        let handle = rig.start(cfg(), false);
        rig.until("a write was tried", || {
            rig.script.0.write_calls.load(Ordering::SeqCst) >= 1
        })
        .await;
        rig.script.writes(Mode::Ok);
        let exit = handle.stop().await.unwrap();
        assert_eq!(exit.lost_records, 0);
        assert_eq!(rig.shared.journal.committed(), 12);
    }
}
