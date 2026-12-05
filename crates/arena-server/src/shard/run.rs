//! The thin async runner around [`ShardCore`].
//!
//! One loop iteration: wait for input, a timer or a journal commit; drain what is already
//! queued (so moves stamped before a flag deadline are stepped before the timer's [`Input::Tick`]);
//! step every input; append the journal records to the shared swap buffer **once**; deliver
//! frames to per-connection bounded queues with `try_send` (a full queue closes that connection
//! and reports it gone to the shard); release frames gated on the journal when the writer's
//! committed mark reaches them, and the same for the notices that must not outrun the journal
//! (`GatedNotice`). The shard never waits for the writer or a socket.

use std::collections::{HashSet, VecDeque};
use std::future::Future;
use std::sync::atomic::{AtomicU32, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock, PoisonError};
use std::time::Duration;
use std::time::Instant as StdInstant;

use arena_core::codec::JournalRec;
use bytes::Bytes;
use tokio::sync::mpsc::error::TryRecvError;
use tokio::sync::{Notify, mpsc, watch};
use tokio::time::Instant;

use super::engine::ShardCore;
use super::types::{
    ConnRef, Effects, Ended, GatedNotice, Input, LiveRow, Metrics, Notice, SnapshotProgress,
};

/// Inputs stepped per loop iteration (`recv_many` batch).
pub const BATCH: usize = 256;

/// The live listing is republished at most this often (centiseconds), and only after a change.
pub const LIVE_EVERY_CS: u64 = 100;

/// A buffer holding this many records wakes the writer before its 10 ms tick (D-17).
pub const FLUSH_RECORDS: usize = 2048;

/// Monotonic time in centiseconds, injected so tests can drive the runner.
pub trait MonoClock: Send + 'static {
    fn now_cs(&self) -> u64;
    /// Completes once `now_cs() >= cs`.
    fn sleep_until(&self, cs: u64) -> impl Future<Output = ()> + Send;
}

fn mono_base() -> std::time::Instant {
    static BASE: OnceLock<std::time::Instant> = OnceLock::new();
    *BASE.get_or_init(std::time::Instant::now)
}

/// Centiseconds on the process-wide monotonic clock (zero at first use). Shard time
/// ([`TokioClock`]) and the `recv_cs` stamp of every socket frame must both come from here, so
/// the flag fairness rule compares like with like.
pub fn mono_now_cs() -> u64 {
    u64::try_from(mono_base().elapsed().as_millis() / 10).unwrap_or(u64::MAX)
}

/// The real clock: [`mono_now_cs`], slept on with tokio's timer.
#[derive(Clone, Copy, Debug, Default)]
pub struct TokioClock;

impl TokioClock {
    pub fn new() -> Self {
        mono_base();
        Self
    }
}

impl MonoClock for TokioClock {
    fn now_cs(&self) -> u64 {
        mono_now_cs()
    }

    fn sleep_until(&self, cs: u64) -> impl Future<Output = ()> + Send {
        let at = mono_base() + Duration::from_millis(cs.saturating_mul(10));
        tokio::time::sleep_until(Instant::from_std(at))
    }
}

/// A clock a test advances by hand; clones share the same time.
#[derive(Clone, Debug)]
pub struct ManualClock {
    now: Arc<watch::Sender<u64>>,
}

impl ManualClock {
    pub fn new(start_cs: u64) -> Self {
        Self {
            now: Arc::new(watch::channel(start_cs).0),
        }
    }

    /// Moves time to `cs` (never backwards) and wakes sleepers.
    pub fn advance_to(&self, cs: u64) {
        self.now.send_modify(|now| *now = (*now).max(cs));
    }
}

impl MonoClock for ManualClock {
    fn now_cs(&self) -> u64 {
        *self.now.borrow()
    }

    fn sleep_until(&self, cs: u64) -> impl Future<Output = ()> + Send {
        let mut rx = self.now.subscribe();
        async move {
            let _ = rx.wait_for(|now| *now >= cs).await;
        }
    }
}

/// Result of offering a frame to a connection's bounded queue.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Delivery {
    Sent,
    /// The queue is full: the runner calls [`ConnSink::overflow`] once.
    Full,
    /// The connection no longer exists.
    Gone,
}

/// Where frames and notices go: the connection layer (later slice) implements it over its
/// registry of bounded queues.
pub trait ConnSink: Send + 'static {
    /// Non-blocking `try_send` into the connection's queue.
    fn try_send(&mut self, conn: ConnRef, frame: Bytes) -> Delivery;
    /// Close `conn` with 4408: its queue overflowed. The runner reports it gone to the shard.
    fn overflow(&mut self, conn: ConnRef);
    /// Facts for the lobby and the connection layer (handles, evictions, refusals).
    fn notice(&mut self, _notice: Notice) {}
}

/// A taken journal batch.
#[derive(Debug, Default)]
pub struct JournalBatch {
    pub records: Vec<JournalRec>,
    pub ended: Vec<Ended>,
    /// Records this shard has handed to the writer so far, this batch included. Pass it to
    /// [`JournalBuf::commit`] once the batch is durable.
    pub mark: u64,
    /// When the oldest record of the batch was appended (`None` for an empty batch): the writer
    /// derives `journal_age` from it while the batch is not yet durable.
    pub oldest: Option<StdInstant>,
}

#[derive(Default)]
struct JournalState {
    records: Vec<JournalRec>,
    ended: Vec<Ended>,
    taken: u64,
    /// When the oldest record now in `records` or `ended` was appended.
    oldest: Option<StdInstant>,
    /// The earliest `end_ms` in `ended`.
    oldest_end_ms: Option<u64>,
}

/// The shard's swap buffer towards the writer. The shard appends once per loop iteration; the
/// writer takes everything every few milliseconds and publishes the committed mark.
#[derive(Default)]
pub struct JournalBuf {
    state: Mutex<JournalState>,
    committed: AtomicU64,
    changed: Notify,
    /// Woken when the buffer reaches [`FLUSH_RECORDS`] (one `Notify` shared by every shard).
    flush_wake: OnceLock<Arc<Notify>>,
}

impl JournalBuf {
    fn lock(&self) -> MutexGuard<'_, JournalState> {
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Moves the records out of `records` and `ended` (their capacity stays with the caller).
    pub fn append(&self, records: &mut Vec<JournalRec>, ended: &mut Vec<Ended>) {
        if records.is_empty() && ended.is_empty() {
            return;
        }
        let mut state = self.lock();
        state.oldest.get_or_insert_with(StdInstant::now);
        if let Some(end_ms) = ended.iter().map(|e| e.end_ms).min() {
            state.oldest_end_ms = Some(state.oldest_end_ms.map_or(end_ms, |o| o.min(end_ms)));
        }
        state.records.append(records);
        state.ended.append(ended);
        if state.records.len() >= FLUSH_RECORDS
            && let Some(wake) = self.flush_wake.get()
        {
            wake.notify_one();
        }
    }

    /// Takes everything appended so far.
    pub fn take(&self) -> JournalBatch {
        self.take_up_to(usize::MAX)
    }

    /// Takes the oldest `max_records` records (all of them when fewer wait), so one transaction
    /// stays bounded after an outage. A partial take is safe: the mark is a count, and the
    /// writer commits the remainder in later batches in the same order. The `Ended` entries
    /// (archive rows) go with the take that drains the records, never before the `End` records
    /// they belong to. While records remain, `oldest` keeps its value: the buffer is still that
    /// far behind.
    pub fn take_up_to(&self, max_records: usize) -> JournalBatch {
        let mut state = self.lock();
        if state.records.len() > max_records {
            let rest = state.records.split_off(max_records);
            let records = std::mem::replace(&mut state.records, rest);
            state.taken += records.len() as u64;
            return JournalBatch {
                records,
                ended: Vec::new(),
                mark: state.taken,
                oldest: state.oldest,
            };
        }
        let records = std::mem::take(&mut state.records);
        let ended = std::mem::take(&mut state.ended);
        state.oldest_end_ms = None;
        state.taken += records.len() as u64;
        JournalBatch {
            records,
            ended,
            mark: state.taken,
            oldest: state.oldest.take(),
        }
    }

    /// Records appended but not yet taken.
    pub fn pending(&self) -> usize {
        self.lock().records.len()
    }

    /// Records (and `Ended` entries) appended but not yet taken, and when the oldest of them
    /// was appended: the input of `journal_age`.
    pub fn pending_since(&self) -> (usize, Option<StdInstant>) {
        let state = self.lock();
        (state.records.len() + state.ended.len(), state.oldest)
    }

    /// The earliest `end_ms` of the ended games appended but not yet taken (their archive rows
    /// are not written).
    pub fn oldest_end_ms(&self) -> Option<u64> {
        self.lock().oldest_end_ms
    }

    /// Records handed to the writer so far (the mark of the last [`JournalBuf::take`]).
    pub fn taken(&self) -> u64 {
        self.lock().taken
    }

    /// Wakes `wake` when this buffer reaches [`FLUSH_RECORDS`]. Set once; later calls are
    /// ignored.
    pub fn set_flush_wake(&self, wake: Arc<Notify>) {
        let _ = self.flush_wake.set(wake);
    }

    /// The writer committed every record up to `mark`; releases gated frames.
    pub fn commit(&self, mark: u64) {
        self.committed.fetch_max(mark, Ordering::Release);
        self.changed.notify_one();
    }

    pub fn committed(&self) -> u64 {
        self.committed.load(Ordering::Acquire)
    }
}

/// Upper bounds (microseconds) of the move handling histogram; the last bucket is `+Inf`.
pub const MOVE_BOUNDS_US: [u64; 11] = [
    50, 100, 250, 500, 1_000, 2_500, 5_000, 10_000, 25_000, 100_000, 1_000_000,
];

/// How long a shard takes to handle moves: for every move stepped, the time from the runner
/// picking up the batch that holds it to the moment the frames of that batch were handed to
/// the connection queues. Frames that wait for the journal commit (`Frame::gate`) are not
/// waited for: the commit is measured by `arena_store_commit_ms`. The wait in the input queue
/// before the batch is picked up and the socket read are not included. Plain atomics.
#[derive(Default)]
pub struct MoveLatency {
    buckets: [AtomicU64; MOVE_BOUNDS_US.len() + 1],
    sum_us: AtomicU64,
    count: AtomicU64,
}

impl MoveLatency {
    /// Counts `moves` moves that each took `elapsed`.
    pub fn record(&self, elapsed: Duration, moves: u64) {
        if moves == 0 {
            return;
        }
        let us = u64::try_from(elapsed.as_micros()).unwrap_or(u64::MAX);
        let slot = MOVE_BOUNDS_US
            .iter()
            .position(|bound| us <= *bound)
            .unwrap_or(MOVE_BOUNDS_US.len());
        self.buckets[slot].fetch_add(moves, Ordering::Relaxed);
        self.sum_us
            .fetch_add(us.saturating_mul(moves), Ordering::Relaxed);
        self.count.fetch_add(moves, Ordering::Relaxed);
    }

    /// Adds this histogram's non-cumulative bucket counts, sum and count to `into`.
    pub fn add_to(&self, into: &mut MoveLatencyTotals) {
        for (slot, bucket) in into.buckets.iter_mut().zip(&self.buckets) {
            *slot += bucket.load(Ordering::Relaxed);
        }
        into.sum_us += self.sum_us.load(Ordering::Relaxed);
        into.count += self.count.load(Ordering::Relaxed);
    }
}

/// [`MoveLatency`] summed over shards.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct MoveLatencyTotals {
    pub buckets: [u64; MOVE_BOUNDS_US.len() + 1],
    pub sum_us: u64,
    pub count: u64,
}

/// State shared between a shard's runner and the rest of the process.
#[derive(Default)]
pub struct Shared {
    pub journal: JournalBuf,
    /// Move handling time of this shard (`arena_move_handle_us_*`).
    pub move_latency: MoveLatency,
    totals: Mutex<Metrics>,
    recoveries_pending: AtomicU32,
    rotation: Mutex<Option<SnapshotProgress>>,
    rotation_changed: Notify,
    /// The shard's live games, sorted by id; replaced whole by the runner (see [`LIVE_EVERY_CS`]).
    live: Mutex<Arc<[LiveRow]>>,
}

impl Shared {
    pub fn new() -> Arc<Self> {
        Arc::new(Self::default())
    }

    /// Recoveries announced to the shard (`Input::ExpectRecoveries`) that have no outcome yet,
    /// as of the runner's last loop iteration. The store driver starts no rotation pass while it
    /// is above zero (the core defers the pass anyway, `SnapshotProgress::deferred`).
    pub fn recoveries_pending(&self) -> u32 {
        self.recoveries_pending.load(Ordering::Acquire)
    }

    /// Progress of the latest snapshot pass the runner stepped (`None` before any).
    pub fn rotation(&self) -> Option<SnapshotProgress> {
        *self.rotation.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Completes when the runner stepped a snapshot pass after the last call; poll
    /// [`Shared::rotation`] afterwards.
    pub async fn rotation_changed(&self) {
        self.rotation_changed.notified().await;
    }

    /// The pass number whose snapshots are all durable: wrapped, not failed, and the writer
    /// committed its `seq_mark`. This is the confirmation the store driver waits for before it
    /// drops the old journal table; check it again after every `JournalBuf::commit`.
    pub fn rotation_confirmed(&self) -> Option<u64> {
        let p = self.rotation()?;
        (p.wrapped && p.failed.is_none() && self.journal.committed() >= p.seq_mark)
            .then_some(p.pass)
    }

    /// The latest published live listing: a pointer clone, the lock is not held while reading.
    pub fn live(&self) -> Arc<[LiveRow]> {
        Arc::clone(&self.live.lock().unwrap_or_else(PoisonError::into_inner))
    }

    fn publish_live(&self, rows: Vec<LiveRow>) {
        *self.live.lock().unwrap_or_else(PoisonError::into_inner) = rows.into();
    }

    /// Running totals of the shard's counters.
    pub fn metrics(&self) -> Metrics {
        *self.totals.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

struct Gated {
    mark: u64,
    to: Vec<ConnRef>,
    bytes: Bytes,
}

/// Connections found full or gone during one loop iteration: each is closed once, reported to
/// the shard once, and gets no further frames in that iteration.
#[derive(Default)]
struct Delivered {
    closed: HashSet<ConnRef>,
    order: Vec<ConnRef>,
}

fn send_all<S: ConnSink>(sink: &mut S, to: &[ConnRef], bytes: &Bytes, out: &mut Delivered) {
    for &conn in to {
        if out.closed.contains(&conn) {
            continue;
        }
        match sink.try_send(conn, bytes.clone()) {
            Delivery::Sent => {}
            Delivery::Full => {
                sink.overflow(conn);
                out.closed.insert(conn);
                out.order.push(conn);
            }
            Delivery::Gone => {
                out.closed.insert(conn);
                out.order.push(conn);
            }
        }
    }
}

/// Drives `core` until the input channel closes or the shard shuts down. Returns the core.
///
/// `rx` is the shard's bounded input queue. Frames are delivered through `sink`; journal
/// records go to `shared.journal`, where the writer takes them and later calls
/// [`JournalBuf::commit`]; frames marked with a gate wait for that.
pub async fn run<C: MonoClock, S: ConnSink>(
    mut core: ShardCore,
    mut rx: mpsc::Receiver<Input>,
    clock: C,
    mut sink: S,
    shared: Arc<Shared>,
) -> ShardCore {
    let mut inbox: Vec<Input> = Vec::with_capacity(BATCH);
    let mut fx = Effects::default();
    let mut gated: VecDeque<Gated> = VecDeque::new();
    let mut gated_notices: VecDeque<GatedNotice> = VecDeque::new();
    let mut delivered = Delivered::default();
    let mut wake = core.step(clock.now_cs(), Input::Tick).next_wake;
    let mut closed = false;
    // The live listing: when it was last published and whether anything changed since (a journal
    // record, or the writer's committed mark moving, which lists a created game).
    let mut live_at: Option<u64> = None;
    let mut live_dirty = false;
    let mut live_committed = 0;
    // Records the last publication had to leave out because they were not committed yet: the
    // commit wakes the loop even when no frame waits for it (a game without sockets).
    let mut live_wait_mark = 0;
    loop {
        if inbox.is_empty() && !closed {
            tokio::select! {
                n = rx.recv_many(&mut inbox, BATCH) => closed = n == 0,
                () = clock.sleep_until(wake.unwrap_or(u64::MAX)), if wake.is_some() => {}
                () = shared.journal.changed.notified(), if !(gated.is_empty() && gated_notices.is_empty()) || live_committed < live_wait_mark => {}
            }
        }
        // Drain what is queued. The timers (`Tick`) are stepped only after the queue was seen
        // empty: when the batch cap cut the drain short, a move stamped before a deadline may
        // still be queued behind it and must be stepped first.
        let mut drained = true;
        while drained {
            if inbox.len() >= BATCH {
                drained = false;
                break;
            }
            match rx.try_recv() {
                Ok(input) => inbox.push(input),
                Err(TryRecvError::Empty) => break,
                Err(TryRecvError::Disconnected) => {
                    closed = true;
                    break;
                }
            }
        }
        let picked_up = StdInstant::now();
        let moves = inbox
            .iter()
            .filter(|input| matches!(input, Input::Move(_)))
            .count() as u64;
        let now = clock.now_cs();
        fx.clear();
        delivered.closed.clear();
        for input in inbox.drain(..) {
            core.step_into(now, input, &mut fx);
        }
        if drained {
            core.step_into(now, Input::Tick, &mut fx);
        }
        wake = fx.next_wake;
        shared
            .recoveries_pending
            .store(core.recoveries_pending(), Ordering::Release);
        if let Some(progress) = fx.snapshot {
            *shared
                .rotation
                .lock()
                .unwrap_or_else(PoisonError::into_inner) = Some(progress);
            shared.rotation_changed.notify_waiters();
        }

        live_dirty |= !fx.journal.is_empty();
        shared.journal.append(&mut fx.journal, &mut fx.ended);
        shared
            .totals
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .add(&fx.metrics);
        for notice in fx.notices.drain(..) {
            sink.notice(notice);
        }
        gated_notices.extend(fx.gated_notices.drain(..));
        let committed = shared.journal.committed();
        while gated_notices.front().is_some_and(|g| g.mark <= committed) {
            if let Some(g) = gated_notices.pop_front() {
                sink.notice(g.notice);
            }
        }
        let mut i = 0;
        while i < gated.len() {
            if gated[i].mark <= committed {
                if let Some(g) = gated.remove(i) {
                    send_all(&mut sink, &g.to, &g.bytes, &mut delivered);
                }
            } else {
                i += 1;
            }
        }
        for frame in fx.frames.drain(..) {
            let to = &fx.conns[frame.to.start as usize..(frame.to.start + frame.to.len) as usize];
            match frame.gate {
                Some(mark) if mark > committed => gated.push_back(Gated {
                    mark,
                    to: to.to_vec(),
                    bytes: frame.bytes,
                }),
                _ => send_all(&mut sink, to, &frame.bytes, &mut delivered),
            }
        }
        shared.move_latency.record(picked_up.elapsed(), moves);
        live_dirty |= committed != live_committed;
        if live_dirty {
            let due = live_at.map_or(now, |at| at.saturating_add(LIVE_EVERY_CS));
            if now >= due {
                shared.publish_live(core.live_rows(committed));
                (live_at, live_dirty, live_committed) = (Some(now), false, committed);
                live_wait_mark = core.journal_seq();
            } else {
                wake = Some(wake.map_or(due, |w| w.min(due)));
            }
        }
        for conn in delivered.order.drain(..) {
            inbox.push(Input::ConnGone { conn });
        }
        if fx.shutdown || (closed && inbox.is_empty()) {
            return core;
        }
    }
}
