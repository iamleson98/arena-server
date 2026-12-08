//! The answer to a `sub` for a game the shards no longer hold (`docs/PROTOCOL.md` §3 `end`,
//! D-51).
//!
//! A game that finished and left memory (60 s after its end), or ended while the client was
//! away across a restart, is not in any shard: the shard emits [`Notice::SubMiss`] and sends
//! nothing. [`ArchiveAnswer::on_miss`] (called by the shard runner, never blocking) puts the
//! miss in a bounded queue; one task reads the result from the archive with
//! [`Reader::game_result`] and sends the documented `end` frame with `"arch":true`, or `err
//! gone` when the game is not archived. Every refusal (queue full, a second lookup of the same
//! socket in flight, a failed or slow lookup) is `err busy` carrying the game id.
//!
//! The task runs at most `archive_answer.permits` lookups at once. That is a semaphore over the
//! same reader pool (`store.readers` connections) that the REST API, the lobby's rating reads
//! and the backup also use: the REST API's default concurrency is what the permits leave, so a
//! flood of stale `sub`s cannot take every connection, but an explicit `api.read_concurrency`,
//! the lobby and a backup still compete for them. A socket has at most one lookup in flight
//! (queued or running), the only per-client limit. Every answer frees the socket's
//! subscription slot for that game. Results are the archive's (the feed lists every archived
//! game, friend games included), so any authenticated user may ask. The shard stays pure: it
//! never reads the store, and the hot path never waits for this task.

use std::collections::HashSet;
use std::future::Future;
use std::sync::atomic::{AtomicU64, Ordering::Relaxed};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock, PoisonError};
use std::time::{Duration, Instant};

use arena_core::codec::{Outcome, Status};
use arena_core::ids::GameId;
use arena_store::{GameEnd, Reader, StoreError};
use bytes::{Bytes, BytesMut};
use tokio::sync::{Semaphore, mpsc, watch};
use tokio::task::{JoinHandle, JoinSet};
use tokio::time::timeout;

use crate::close::CloseReason;
use crate::registry::{NoticeHandler, Registry};
use crate::rest::{result_token, status_name};
use crate::shard::{ConnRef, Delivery, Notice};
use crate::supervisor::CoreGuard;
use crate::wire::{self, ErrCode};

/// A lookup that takes longer is answered `err busy`: the client asks again.
const LOOKUP_TIMEOUT: Duration = Duration::from_secs(2);
/// Upper bounds (ms) of the lookup histogram; the last bucket is `+Inf`.
const LOOKUP_BOUNDS_MS: [u64; 9] = [1, 2, 5, 10, 25, 50, 100, 250, 1000];
const LOOKUP_LABELS: [&str; 10] = [
    "1", "2", "5", "10", "25", "50", "100", "250", "1000", "+Inf",
];

/// Where a result is read from: the store's reader, or a double in tests.
pub trait Lookup: Send + Sync + 'static {
    fn game_result(
        &self,
        id: u64,
    ) -> impl Future<Output = Result<Option<GameEnd>, StoreError>> + Send;
}

impl Lookup for Reader {
    fn game_result(
        &self,
        id: u64,
    ) -> impl Future<Output = Result<Option<GameEnd>, StoreError>> + Send {
        Reader::game_result(self, id)
    }
}

/// Where the answers go: the socket registry, or a recorder in tests.
pub trait Frames: Send + Sync + 'static {
    fn send(&self, conn: ConnRef, frame: Bytes);
    /// The `sub` of `conn` for `game_id` was answered without a seat: the socket must not count
    /// it among its subscriptions (it would take one of its 16 for a game it does not watch).
    fn release(&self, conn: ConnRef, game_id: u64);
}

impl Frames for Registry {
    /// Non-blocking, like a shard's frame; a socket whose queue is full is closed as slow.
    fn send(&self, conn: ConnRef, frame: Bytes) {
        if self.try_send(conn, &frame) == Delivery::Full {
            self.close(conn, CloseReason::SlowConsumer);
        }
    }

    fn release(&self, conn: ConnRef, game_id: u64) {
        self.release_sub(conn, game_id);
    }
}

/// One `sub` that missed: the socket and the game it asked for.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Miss {
    pub conn: ConnRef,
    pub game_id: u64,
}

/// The queue's producer side, the per-socket guard and the counters. Shared by the shard
/// runners (through the notice handler) and the task.
pub struct ArchiveAnswer {
    tx: mpsc::Sender<Miss>,
    /// Sockets with a lookup queued or running; at most `archive_answer.queue` plus the permits.
    inflight: Mutex<HashSet<ConnRef>>,
    /// Set once the server exists (the registry is part of it); no socket asks before that.
    frames: OnceLock<Arc<dyn Frames>>,
    requests_total: AtomicU64,
    hits_total: AtomicU64,
    not_found_total: AtomicU64,
    busy_total: AtomicU64,
    errors_total: AtomicU64,
    lookup_buckets: [AtomicU64; 10],
    lookup_us_sum: AtomicU64,
    lookup_count: AtomicU64,
}

impl ArchiveAnswer {
    /// The shared part and the queue the task reads, `queue` deep.
    pub fn new(queue: usize) -> (Arc<Self>, mpsc::Receiver<Miss>) {
        let (tx, rx) = mpsc::channel(queue.max(1));
        let answer = Arc::new(Self {
            tx,
            inflight: Mutex::new(HashSet::new()),
            frames: OnceLock::new(),
            requests_total: AtomicU64::new(0),
            hits_total: AtomicU64::new(0),
            not_found_total: AtomicU64::new(0),
            busy_total: AtomicU64::new(0),
            errors_total: AtomicU64::new(0),
            lookup_buckets: std::array::from_fn(|_| AtomicU64::new(0)),
            lookup_us_sum: AtomicU64::new(0),
            lookup_count: AtomicU64::new(0),
        });
        (answer, rx)
    }

    /// Connects the answers to the sockets. Once.
    pub fn attach(&self, frames: Arc<dyn Frames>) {
        let _ = self.frames.set(frames);
    }

    /// Wraps `inner` so that [`Notice::SubMiss`] reaches [`ArchiveAnswer::on_miss`] and every
    /// other notice reaches `inner`.
    pub fn notice_handler(self: &Arc<Self>, inner: NoticeHandler) -> NoticeHandler {
        let answer = Arc::clone(self);
        Arc::new(move |notice| match notice {
            Notice::SubMiss { conn, game_id } => answer.on_miss(conn, game_id),
            other => inner(other),
        })
    }

    fn lock(&self) -> MutexGuard<'_, HashSet<ConnRef>> {
        self.inflight.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Queues a miss, or answers `err busy` at once when the socket already has a lookup in
    /// flight or the queue is full. Never blocks: it runs on a shard's thread.
    pub fn on_miss(&self, conn: ConnRef, game_id: u64) {
        self.requests_total.fetch_add(1, Relaxed);
        if !self.lock().insert(conn) {
            self.busy(conn, game_id);
            return;
        }
        if self.tx.try_send(Miss { conn, game_id }).is_err() {
            self.lock().remove(&conn);
            self.busy(conn, game_id);
        }
    }

    fn busy(&self, conn: ConnRef, game_id: u64) {
        self.busy_total.fetch_add(1, Relaxed);
        self.reply(conn, game_id, &err_frame(game_id, ErrCode::Busy));
    }

    /// Frees the socket's subscription slot, then sends the answer (so the slot is free by the
    /// time the client reacts to it).
    fn reply(&self, conn: ConnRef, game_id: u64, frame: &Bytes) {
        if let Some(frames) = self.frames.get() {
            frames.release(conn, game_id);
            frames.send(conn, frame.clone());
        }
    }

    fn observe(&self, took: Duration) {
        let ms = u64::try_from(took.as_millis()).unwrap_or(u64::MAX);
        let slot = LOOKUP_BOUNDS_MS
            .iter()
            .position(|bound| ms <= *bound)
            .unwrap_or(LOOKUP_BOUNDS_MS.len());
        self.lookup_buckets[slot].fetch_add(1, Relaxed);
        self.lookup_us_sum
            .fetch_add(u64::try_from(took.as_micros()).unwrap_or(u64::MAX), Relaxed);
        self.lookup_count.fetch_add(1, Relaxed);
    }

    /// Misses waiting for the task (gauge).
    pub fn queue_depth(&self) -> usize {
        self.tx.max_capacity() - self.tx.capacity()
    }

    /// Every series with its current value, as `StoreMetrics::visit` does (`_total` are
    /// counters; `*_bucket` and `*_count` form the lookup histogram, in milliseconds).
    pub fn visit(
        &self,
        mut f: impl FnMut(&'static str, Option<(&'static str, &'static str)>, u64),
    ) {
        let get = |c: &AtomicU64| c.load(Relaxed);
        f(
            "arena_archive_answer_requests_total",
            None,
            get(&self.requests_total),
        );
        f(
            "arena_archive_answer_hits_total",
            None,
            get(&self.hits_total),
        );
        f(
            "arena_archive_answer_not_found_total",
            None,
            get(&self.not_found_total),
        );
        f(
            "arena_archive_answer_busy_total",
            None,
            get(&self.busy_total),
        );
        f(
            "arena_archive_answer_errors_total",
            None,
            get(&self.errors_total),
        );
        f(
            "arena_archive_answer_queue",
            None,
            self.queue_depth() as u64,
        );
        f(
            "arena_archive_answer_inflight",
            None,
            self.lock().len() as u64,
        );
        let mut cumulative = 0;
        for (bucket, label) in self.lookup_buckets.iter().zip(LOOKUP_LABELS) {
            cumulative += get(bucket);
            f(
                "arena_archive_answer_lookup_ms_bucket",
                Some(("le", label)),
                cumulative,
            );
        }
        f(
            "arena_archive_answer_lookup_ms_count",
            None,
            get(&self.lookup_count),
        );
        f(
            "arena_archive_answer_lookup_us_total",
            None,
            get(&self.lookup_us_sum),
        );
    }
}

fn err_frame(game_id: u64, code: ErrCode) -> Bytes {
    let gid = GameId::new(game_id).map(GameId::encode);
    let mut buf = BytesMut::with_capacity(128);
    wire::write_err(&mut buf, gid.as_ref(), code);
    buf.freeze()
}

/// The `end` frame of an archived game: `v` is the plies plus one, and `arch` marks it final.
/// The archive keeps each side's clock after its last move only. The side that lost on time
/// (`outoftime`: the outcome names the winner) shows 0, as in the live `end`; `timeout` (a
/// player left, the opponent is awarded the win) and every other status show the stored clocks.
fn end_frame(gid: &[u8; 8], end: &GameEnd) -> Bytes {
    let (mut white, mut black) = (end.white_cs, end.black_cs);
    if end.status == Status::OutOfTime {
        match end.outcome {
            Outcome::White => black = 0,
            Outcome::Black => white = 0,
            Outcome::Draw | Outcome::None => {}
        }
    }
    let mut buf = BytesMut::with_capacity(160);
    wire::write_end_arch(
        &mut buf,
        gid,
        end.plies.saturating_add(1),
        status_name(end.status),
        result_token(end.outcome),
        white,
        black,
    );
    buf.freeze()
}

/// The running task.
pub struct ArchiveTask {
    stop: watch::Sender<bool>,
    handle: JoinHandle<()>,
}

impl ArchiveTask {
    /// Stops the task and its lookups in flight; misses still queued are dropped (those
    /// clients reconnect to the next process).
    pub async fn stop(self) {
        let _ = self.stop.send(true);
        let _ = self.handle.await;
    }

    /// Ends the task without waiting for it.
    pub fn abort(&self) {
        self.handle.abort();
    }
}

/// Starts the task: at most `permits` lookups at once. `guard` reports its death.
pub fn spawn<L: Lookup>(
    lookup: Arc<L>,
    answer: Arc<ArchiveAnswer>,
    rx: mpsc::Receiver<Miss>,
    permits: usize,
    guard: CoreGuard,
) -> ArchiveTask {
    let (stop, stopped) = watch::channel(false);
    let handle = tokio::spawn(async move {
        let _guard = guard;
        run(lookup, answer, rx, permits, stopped).await;
    });
    ArchiveTask { stop, handle }
}

async fn run<L: Lookup>(
    lookup: Arc<L>,
    answer: Arc<ArchiveAnswer>,
    mut rx: mpsc::Receiver<Miss>,
    permits: usize,
    mut stopped: watch::Receiver<bool>,
) {
    let slots = Arc::new(Semaphore::new(permits.max(1)));
    let mut lookups = JoinSet::new();
    loop {
        tokio::select! {
            biased;
            // The guard `wait_for` returns is not `Send`: keep it out of the select.
            () = async { let _ = stopped.wait_for(|s| *s).await; } => break,
            Some(_) = lookups.join_next(), if !lookups.is_empty() => {}
            miss = rx.recv() => {
                let Some(miss) = miss else { break };
                let permit = tokio::select! {
                    permit = Arc::clone(&slots).acquire_owned() => permit,
                    () = async { let _ = stopped.wait_for(|s| *s).await; } => break,
                };
                let Ok(permit) = permit else { break };
                let (lookup, answer) = (Arc::clone(&lookup), Arc::clone(&answer));
                lookups.spawn(async move {
                    resolve(&*lookup, &answer, miss).await;
                    drop(permit);
                });
            }
        }
    }
    lookups.shutdown().await;
}

/// Looks one game up and answers its socket.
async fn resolve<L: Lookup>(lookup: &L, answer: &ArchiveAnswer, miss: Miss) {
    let started = Instant::now();
    let found = timeout(LOOKUP_TIMEOUT, lookup.game_result(miss.game_id)).await;
    answer.observe(started.elapsed());
    let gid = GameId::new(miss.game_id).map(GameId::encode);
    let frame = match (&found, gid) {
        (Ok(Ok(Some(end))), Some(gid)) => {
            answer.hits_total.fetch_add(1, Relaxed);
            end_frame(&gid, end)
        }
        (Ok(Ok(_)), _) => {
            answer.not_found_total.fetch_add(1, Relaxed);
            err_frame(miss.game_id, ErrCode::Gone)
        }
        (Ok(Err(error)), _) => {
            tracing::warn!(%error, "archive lookup failed");
            answer.errors_total.fetch_add(1, Relaxed);
            err_frame(miss.game_id, ErrCode::Busy)
        }
        (Err(_), _) => {
            tracing::warn!("archive lookup timed out");
            answer.errors_total.fetch_add(1, Relaxed);
            err_frame(miss.game_id, ErrCode::Busy)
        }
    };
    answer.reply(miss.conn, miss.game_id, &frame);
    answer.lock().remove(&miss.conn);
}

#[cfg(test)]
mod tests {
    use std::collections::HashMap;

    use tokio::sync::Notify;

    use super::*;
    use crate::supervisor::Supervisor;

    const GAME: u64 = 5;
    const GID: &str = "00000005";

    fn conn(idx: u32) -> ConnRef {
        ConnRef { idx, generation: 1 }
    }

    /// Games by id; a lookup of a game in `held` waits until `release`.
    #[derive(Default)]
    struct Archive {
        games: HashMap<u64, GameEnd>,
        held: bool,
        started: AtomicU64,
        release: Notify,
        fail: bool,
    }

    impl Lookup for Archive {
        async fn game_result(&self, id: u64) -> Result<Option<GameEnd>, StoreError> {
            self.started.fetch_add(1, Relaxed);
            if self.held {
                self.release.notified().await;
            }
            if self.fail {
                return Err(StoreError::Corrupt("test"));
            }
            Ok(self.games.get(&id).copied())
        }
    }

    #[derive(Default)]
    struct Recorder {
        sent: Mutex<Vec<(ConnRef, String)>>,
        released: Mutex<Vec<(ConnRef, u64)>>,
    }

    impl Frames for Recorder {
        fn send(&self, conn: ConnRef, frame: Bytes) {
            let text = String::from_utf8(frame.to_vec()).unwrap();
            self.sent.lock().unwrap().push((conn, text));
        }

        fn release(&self, conn: ConnRef, game_id: u64) {
            self.released.lock().unwrap().push((conn, game_id));
        }
    }

    impl Recorder {
        fn texts(&self, conn: ConnRef) -> Vec<String> {
            let sent = self.sent.lock().unwrap();
            sent.iter()
                .filter(|(c, _)| *c == conn)
                .map(|(_, t)| t.clone())
                .collect()
        }
    }

    fn resign_game() -> GameEnd {
        GameEnd {
            status: Status::Resign,
            outcome: Outcome::White,
            plies: 7,
            white_cs: 17_000,
            black_cs: 16_990,
        }
    }

    struct Rig {
        answer: Arc<ArchiveAnswer>,
        frames: Arc<Recorder>,
        archive: Arc<Archive>,
        task: ArchiveTask,
    }

    fn rig(archive: Archive, queue: usize, permits: usize) -> Rig {
        let archive = Arc::new(archive);
        let frames = Arc::new(Recorder::default());
        let (answer, rx) = ArchiveAnswer::new(queue);
        answer.attach(Arc::clone(&frames) as Arc<dyn Frames>);
        let task = spawn(
            Arc::clone(&archive),
            Arc::clone(&answer),
            rx,
            permits,
            Supervisor::detached().guard("archive-answer"),
        );
        Rig {
            answer,
            frames,
            archive,
            task,
        }
    }

    async fn until(what: &str, mut done: impl FnMut() -> bool) {
        for _ in 0..500 {
            if done() {
                return;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        panic!("timed out waiting for {what}");
    }

    #[tokio::test]
    async fn an_archived_game_is_answered_with_the_exact_end_frame() {
        let mut archive = Archive::default();
        archive.games.insert(GAME, resign_game());
        let rig = rig(archive, 8, 2);
        rig.answer.on_miss(conn(1), GAME);
        until("the answer", || !rig.frames.texts(conn(1)).is_empty()).await;
        assert_eq!(
            rig.frames.texts(conn(1)),
            [format!(
                "{{\"t\":\"end\",\"d\":{{\"g\":\"{GID}\",\"v\":8,\"st\":\"resign\",\"res\":\"1-0\",\"c\":{{\"w\":17000,\"b\":16990}},\"arch\":true}}}}"
            )]
        );
        rig.task.stop().await;
    }

    #[test]
    fn only_the_side_that_lost_on_time_shows_zero() {
        let game = |status, outcome| GameEnd {
            status,
            outcome,
            plies: 4,
            white_cs: 9,
            black_cs: 8,
        };
        let clocks = |end: GameEnd| {
            let gid = GameId::new(GAME).unwrap().encode();
            let text = String::from_utf8(end_frame(&gid, &end).to_vec()).unwrap();
            let v: serde_json::Value = serde_json::from_str(&text).unwrap();
            (
                v["d"]["c"]["w"].as_u64().unwrap(),
                v["d"]["c"]["b"].as_u64().unwrap(),
            )
        };
        // The loser is named by the outcome, not by whose turn it was.
        assert_eq!(clocks(game(Status::OutOfTime, Outcome::Black)), (0, 8));
        assert_eq!(clocks(game(Status::OutOfTime, Outcome::White)), (9, 0));
        assert_eq!(clocks(game(Status::OutOfTime, Outcome::Draw)), (9, 8));
        // A player who left lost no clock: nothing is zeroed.
        assert_eq!(clocks(game(Status::Timeout, Outcome::White)), (9, 8));
        assert_eq!(clocks(game(Status::Resign, Outcome::White)), (9, 8));
    }

    #[tokio::test]
    async fn a_game_that_is_not_archived_is_gone_with_its_id() {
        let rig = rig(Archive::default(), 8, 2);
        rig.answer.on_miss(conn(1), GAME);
        until("the answer", || !rig.frames.texts(conn(1)).is_empty()).await;
        let frame: serde_json::Value = serde_json::from_str(&rig.frames.texts(conn(1))[0]).unwrap();
        assert_eq!(frame["t"], "err");
        assert_eq!(frame["d"]["g"], GID);
        assert_eq!(frame["d"]["c"], "gone");
        rig.task.stop().await;
    }

    #[tokio::test]
    async fn every_answer_frees_the_subscription_slot_of_the_game() {
        let mut archive = Archive::default();
        archive.games.insert(GAME, resign_game());
        let rig = rig(archive, 8, 2);
        rig.answer.on_miss(conn(1), GAME); // archived: `end`
        rig.answer.on_miss(conn(2), 9); // not archived: `gone`
        until("the answers", || {
            !rig.frames.texts(conn(1)).is_empty() && !rig.frames.texts(conn(2)).is_empty()
        })
        .await;
        rig.answer.on_miss(conn(2), 10); // refused or answered, either way released
        until("the third answer", || rig.frames.texts(conn(2)).len() == 2).await;
        let mut released = rig.frames.released.lock().unwrap().clone();
        released.sort_by_key(|(c, g)| (c.idx, *g));
        assert_eq!(released, [(conn(1), GAME), (conn(2), 9), (conn(2), 10)]);
        rig.task.stop().await;
    }

    #[tokio::test]
    async fn a_failed_lookup_is_busy_with_its_id() {
        let rig = rig(
            Archive {
                fail: true,
                ..Archive::default()
            },
            8,
            2,
        );
        rig.answer.on_miss(conn(1), GAME);
        until("the answer", || !rig.frames.texts(conn(1)).is_empty()).await;
        let frame: serde_json::Value = serde_json::from_str(&rig.frames.texts(conn(1))[0]).unwrap();
        assert_eq!(
            (frame["d"]["g"].as_str(), frame["d"]["c"].as_str()),
            (Some(GID), Some("busy"))
        );
        assert_eq!(rig.answer.errors_total.load(Relaxed), 1);
        rig.task.stop().await;
    }

    #[tokio::test]
    async fn a_full_queue_is_answered_busy_with_the_game_id() {
        let rig = rig(
            Archive {
                held: true,
                ..Archive::default()
            },
            1,
            1,
        );
        // The first lookup holds the only permit; the second is taken off the queue and waits
        // for the permit; the third fills the queue; the fourth finds it full.
        rig.answer.on_miss(conn(1), GAME);
        until("the first lookup", || {
            rig.archive.started.load(Relaxed) == 1
        })
        .await;
        rig.answer.on_miss(conn(2), GAME);
        until("the second miss to leave the queue", || {
            rig.answer.queue_depth() == 0
        })
        .await;
        rig.answer.on_miss(conn(3), GAME);
        assert_eq!(rig.answer.queue_depth(), 1);
        rig.answer.on_miss(conn(4), GAME);
        let busy = rig.frames.texts(conn(4));
        assert_eq!(busy.len(), 1);
        assert!(
            busy[0].contains(&format!("\"g\":\"{GID}\"")) && busy[0].contains("\"c\":\"busy\"")
        );
        assert!(rig.frames.texts(conn(3)).is_empty());
        assert_eq!(rig.answer.busy_total.load(Relaxed), 1);
        // A socket refused for a full queue is not left marked as in flight.
        assert!(!rig.answer.lock().contains(&conn(4)));
        rig.task.stop().await;
    }

    #[tokio::test]
    async fn a_socket_has_one_lookup_in_flight() {
        let mut archive = Archive {
            held: true,
            ..Archive::default()
        };
        archive.games.insert(GAME, resign_game());
        let rig = rig(archive, 8, 2);
        rig.answer.on_miss(conn(1), GAME);
        rig.answer.on_miss(conn(1), 6);
        let texts = rig.frames.texts(conn(1));
        assert_eq!(texts.len(), 1, "the second lookup is refused at once");
        assert!(texts[0].contains("\"g\":\"00000006\"") && texts[0].contains("\"c\":\"busy\""));
        // Another socket is not held back by it.
        rig.answer.on_miss(conn(2), GAME);
        until("both lookups", || rig.archive.started.load(Relaxed) == 2).await;
        rig.archive.release.notify_waiters();
        until("the answers", || {
            !rig.frames.texts(conn(2)).is_empty() && rig.frames.texts(conn(1)).len() == 2
        })
        .await;
        assert!(rig.frames.texts(conn(1))[1].contains("\"t\":\"end\""));
        // The answer frees the socket for its next lookup.
        until("the socket to be free", || {
            !rig.answer.lock().contains(&conn(1))
        })
        .await;
        rig.answer.on_miss(conn(1), GAME);
        assert!(rig.answer.lock().contains(&conn(1)));
        rig.task.stop().await;
    }

    #[tokio::test]
    async fn the_notice_handler_takes_sub_misses_and_passes_the_rest_on() {
        let rig = rig(Archive::default(), 8, 2);
        let seen = Arc::new(Mutex::new(Vec::new()));
        let inner: NoticeHandler = {
            let seen = Arc::clone(&seen);
            Arc::new(move |notice| seen.lock().unwrap().push(format!("{notice:?}")))
        };
        let handler = rig.answer.notice_handler(inner);
        handler(Notice::SubMiss {
            conn: conn(1),
            game_id: GAME,
        });
        handler(Notice::SubRefused {
            conn: conn(1),
            game_id: GAME,
        });
        assert_eq!(seen.lock().unwrap().len(), 1);
        assert_eq!(rig.answer.requests_total.load(Relaxed), 1);
        until("the answer", || !rig.frames.texts(conn(1)).is_empty()).await;
        rig.task.stop().await;
    }

    #[tokio::test]
    async fn metrics_count_the_lookups() {
        let mut archive = Archive::default();
        archive.games.insert(GAME, resign_game());
        let rig = rig(archive, 8, 2);
        rig.answer.on_miss(conn(1), GAME);
        rig.answer.on_miss(conn(2), 9);
        until("the answers", || {
            !rig.frames.texts(conn(1)).is_empty() && !rig.frames.texts(conn(2)).is_empty()
        })
        .await;
        let mut series = HashMap::new();
        rig.answer.visit(|name, label, value| {
            series.insert((name, label.map(|(_, v)| v)), value);
        });
        assert_eq!(series[&("arena_archive_answer_requests_total", None)], 2);
        assert_eq!(series[&("arena_archive_answer_hits_total", None)], 1);
        assert_eq!(series[&("arena_archive_answer_not_found_total", None)], 1);
        assert_eq!(series[&("arena_archive_answer_lookup_ms_count", None)], 2);
        assert_eq!(
            series[&("arena_archive_answer_lookup_ms_bucket", Some("+Inf"))],
            2
        );
        rig.task.stop().await;
    }
}
