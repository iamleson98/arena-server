//! The registry of authenticated sockets and the [`ConnSink`] the shard runners deliver through.
//!
//! * Sockets live in `shards` sharded slabs. A [`ConnRef`] is `(slot << bits | shard, generation)`:
//!   a slot is reused with a new generation, so a frame meant for the old occupant is dropped.
//! * Each socket owns a bounded `mpsc<Bytes>`; the registry holds the only sender, so removing
//!   the entry ends the socket's queue. The shard `try_send`s; a full queue closes that socket
//!   with 4408 (the runner calls [`ConnSink::overflow`]). "Full" means 128 frames **or** the byte
//!   cap (`outbound_queue_bytes`): the socket task gives the bytes back as it takes frames out
//!   ([`ConnShared::frame_taken`]).
//! * Liveness is one `AtomicU32` per socket (`last_seen`, seconds). One sweeper per registry shard
//!   runs every few seconds and closes sockets silent for longer than the idle timeout; there is
//!   no per-socket timer.
//! * A user index (`user -> sockets, oldest first`) enforces the per-user socket cap: when a user
//!   opens one socket too many the oldest one that holds no game is closed with 4409. Slice 7's
//!   lobby finds a user's socket with [`Registry::newest_conn`] to put into `PlayerInit::conn`.
//!   [`Registry::close_user`] closes every socket of a user (the deny list, 4403).
//!
//! Lock order: a registry shard lock and a user-index lock are never held together.

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU8, AtomicU32, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::Instant;

use bytes::{Bytes, BytesMut};
use rand::RngExt;
use tokio::sync::mpsc::error::TrySendError;
use tokio::sync::{Notify, mpsc};

use crate::close::CloseReason;
use crate::shard::{ConnRef, ConnSink, Delivery, GameHandle, Notice};
use crate::wire;

/// Game handles a socket remembers; the oldest is forgotten beyond this. The socket task lets a
/// client hold at most `conn::MAX_SUBS` (16) subscriptions, so the cache has room for those
/// plus the games a lobby bound to the socket. A forgotten handle is harmless: an unsubscribe
/// does not need it (`Input::UnsubscribeId`) and a command on it is answered `err gone`.
const MAX_HANDLES: usize = 32;

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(PoisonError::into_inner)
}

/// A set of shard indexes, so `ConnGone` reaches exactly the shards a socket was involved with.
#[derive(Default)]
pub struct ShardSet {
    words: Vec<u64>,
}

impl ShardSet {
    pub fn insert(&mut self, shard: usize) {
        let word = shard / 64;
        if self.words.len() <= word {
            self.words.resize(word + 1, 0);
        }
        self.words[word] |= 1 << (shard % 64);
    }

    pub fn iter(&self) -> impl Iterator<Item = usize> + '_ {
        self.words.iter().enumerate().flat_map(|(w, &bits)| {
            (0..64)
                .filter(move |b| bits & (1 << b) != 0)
                .map(move |b| w * 64 + b)
        })
    }
}

/// What a socket task and the registry share about one socket.
pub struct ConnShared {
    last_seen_s: AtomicU32,
    reason: AtomicU8,
    wake: Notify,
    handles: Mutex<Vec<(u64, GameHandle)>>,
    /// Games whose `sub` was answered without a seat (an archived result, `gone`, `busy`): the
    /// socket task drops them from its subscription count before its next frame.
    released: Mutex<Vec<u64>>,
    has_released: AtomicBool,
    /// Every shard a game was ever bound to this socket from (never shrinks while the socket
    /// lives): the shards that must hear `ConnGone` even if the socket never wrote to them.
    bound_shards: Mutex<ShardSet>,
    /// Bytes of the frames sitting in the socket's queue.
    queued_bytes: AtomicUsize,
}

impl ConnShared {
    fn new(now_s: u32) -> Self {
        Self {
            last_seen_s: AtomicU32::new(now_s),
            reason: AtomicU8::new(0),
            wake: Notify::new(),
            handles: Mutex::new(Vec::new()),
            released: Mutex::new(Vec::new()),
            has_released: AtomicBool::new(false),
            bound_shards: Mutex::new(ShardSet::default()),
            queued_bytes: AtomicUsize::new(0),
        }
    }

    /// The socket task took a frame of `len` bytes out of its queue.
    pub fn frame_taken(&self, len: usize) {
        self.queued_bytes.fetch_sub(len, Ordering::Relaxed);
    }

    /// Bytes currently queued for the socket.
    pub fn queued_bytes(&self) -> usize {
        self.queued_bytes.load(Ordering::Relaxed)
    }

    /// Adds the shards of every game ever bound to this socket to `into`.
    pub fn collect_bound_shards(&self, into: &mut ShardSet) {
        for shard in lock(&self.bound_shards).iter() {
            into.insert(shard);
        }
    }

    pub fn touch(&self, now_s: u32) {
        self.last_seen_s.store(now_s, Ordering::Relaxed);
    }

    /// Asks the socket task to close for `reason`. Only the first request counts; returns
    /// whether this call was it.
    pub fn request_close(&self, reason: CloseReason) -> bool {
        let first = self
            .reason
            .compare_exchange(0, reason.as_u8(), Ordering::AcqRel, Ordering::Acquire)
            .is_ok();
        if first {
            self.wake.notify_one();
        }
        first
    }

    pub fn close_reason(&self) -> Option<CloseReason> {
        CloseReason::from_u8(self.reason.load(Ordering::Acquire))
    }

    /// Completes when a close was requested.
    pub async fn closed(&self) -> CloseReason {
        loop {
            if let Some(reason) = self.close_reason() {
                return reason;
            }
            self.wake.notified().await;
        }
    }

    /// Remembers the handle the shard gave this socket for `game_id` (from `Notice::Bound`).
    pub fn bind(&self, game_id: u64, handle: GameHandle) {
        lock(&self.bound_shards).insert(usize::from(handle.shard));
        let mut handles = lock(&self.handles);
        if let Some(entry) = handles.iter_mut().find(|(id, _)| *id == game_id) {
            entry.1 = handle;
            return;
        }
        if handles.len() >= MAX_HANDLES {
            handles.remove(0);
        }
        handles.push((game_id, handle));
    }

    pub fn handle(&self, game_id: u64) -> Option<GameHandle> {
        lock(&self.handles)
            .iter()
            .find(|(id, _)| *id == game_id)
            .map(|(_, h)| *h)
    }

    /// The `sub` for `game_id` was answered without a seat: the socket's subscription slot is
    /// free again.
    pub fn release_sub(&self, game_id: u64) {
        lock(&self.released).push(game_id);
        self.has_released.store(true, Ordering::Release);
    }

    /// The games released since the last call (no allocation when there are none).
    pub fn take_released(&self) -> Vec<u64> {
        if !self.has_released.swap(false, Ordering::AcqRel) {
            return Vec::new();
        }
        std::mem::take(&mut *lock(&self.released))
    }

    pub fn forget(&self, game_id: u64) {
        lock(&self.handles).retain(|(id, _)| *id != game_id);
    }

    /// True while the socket holds a handle to some game (it is playing or watching).
    pub fn in_game(&self) -> bool {
        !lock(&self.handles).is_empty()
    }
}

struct Entry {
    tx: mpsc::Sender<Bytes>,
    shared: Arc<ConnShared>,
    /// `None` for a guest socket: it is in no user's list.
    user: Option<u64>,
}

impl Entry {
    /// Non-blocking enqueue, refused when the queue holds `max_bytes` already. The frame is
    /// charged first and given back when it is not queued, so the count never undercounts.
    fn offer(&self, frame: Bytes, max_bytes: usize) -> Delivery {
        let len = frame.len();
        let queued = self.shared.queued_bytes.fetch_add(len, Ordering::Relaxed);
        // A frame into an empty queue always fits: a `full` is never refused for its own size.
        if queued > 0 && queued.saturating_add(len) > max_bytes {
            self.shared.frame_taken(len);
            return Delivery::Full;
        }
        match self.tx.try_send(frame) {
            Ok(()) => Delivery::Sent,
            Err(error) => {
                self.shared.frame_taken(len);
                match error {
                    TrySendError::Full(_) => Delivery::Full,
                    TrySendError::Closed(_) => Delivery::Gone,
                }
            }
        }
    }
}

struct Slot {
    generation: u32,
    entry: Option<Entry>,
}

#[derive(Default)]
struct RegShard {
    slots: Vec<Slot>,
    free: Vec<u32>,
}

/// Sockets of each user, oldest first.
type UserMap = HashMap<u64, Vec<UserConn>>;

struct UserConn {
    conn: ConnRef,
    shared: Arc<ConnShared>,
}

/// What a freshly registered socket gets.
pub struct Registration {
    pub conn: ConnRef,
    pub rx: mpsc::Receiver<Bytes>,
    pub shared: Arc<ConnShared>,
    /// Older sockets of the same user that were told to close (per-user cap).
    pub evicted: usize,
}

pub struct Registry {
    shards: Box<[Mutex<RegShard>]>,
    mask: u32,
    bits: u32,
    next: AtomicU32,
    live: AtomicUsize,
    users: Box<[Mutex<UserMap>]>,
    queue_depth: usize,
    queue_bytes: usize,
    per_user: usize,
    epoch: Instant,
}

impl Registry {
    /// `shards` is rounded up to a power of two. A socket's queue holds `queue_depth` frames and
    /// `queue_bytes` bytes at most.
    pub fn new(shards: usize, queue_depth: usize, queue_bytes: usize, per_user: usize) -> Self {
        let n = shards.max(1).next_power_of_two();
        Self {
            shards: (0..n).map(|_| Mutex::default()).collect(),
            mask: u32::try_from(n - 1).unwrap_or(0),
            bits: n.trailing_zeros(),
            next: AtomicU32::new(0),
            live: AtomicUsize::new(0),
            users: (0..n).map(|_| Mutex::default()).collect(),
            queue_depth: queue_depth.max(1),
            queue_bytes: queue_bytes.max(1),
            per_user: per_user.max(1),
            epoch: Instant::now(),
        }
    }

    pub fn shard_count(&self) -> usize {
        self.shards.len()
    }

    /// Seconds since the registry was created: the unit of `last_seen`.
    pub fn now_s(&self) -> u32 {
        u32::try_from(self.epoch.elapsed().as_secs()).unwrap_or(u32::MAX)
    }

    /// Registered sockets right now: authenticated players and guests.
    pub fn len(&self) -> usize {
        self.live.load(Ordering::Relaxed)
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    fn locate(&self, conn: ConnRef) -> (&Mutex<RegShard>, usize) {
        (
            &self.shards[(conn.idx & self.mask) as usize],
            (conn.idx >> self.bits) as usize,
        )
    }

    fn user_shard(&self, user: u64) -> &Mutex<UserMap> {
        let h = user.wrapping_mul(0x9E37_79B9_7F4A_7C15) >> 32;
        &self.users[(h as usize) & (self.users.len() - 1)]
    }

    /// Adds a socket of `user`. Beyond the per-user cap the oldest socket without a game is
    /// told to close (4409).
    pub fn register(&self, user: u64) -> Registration {
        let (conn, rx, shared) = self.insert(Some(user));
        let mut evicted = 0;
        {
            let mut users = lock(self.user_shard(user));
            let conns = users.entry(user).or_default();
            conns.push(UserConn {
                conn,
                shared: Arc::clone(&shared),
            });
            // Close the oldest socket that holds no game; only when every older socket is in a
            // game does the oldest of them go. The new socket is never the victim.
            while conns.len() > self.per_user {
                let older = &conns[..conns.len() - 1];
                let victim = older.iter().position(|c| !c.shared.in_game()).unwrap_or(0);
                if conns
                    .remove(victim)
                    .shared
                    .request_close(CloseReason::Replaced)
                {
                    evicted += 1;
                }
            }
        }
        Registration {
            conn,
            rx,
            shared,
            evicted,
        }
    }

    /// Adds a guest socket (`GET /watch`, D-52): it belongs to no user, so it is in no per-user
    /// list, counts against no user's cap and is never addressed by user (`newest_conn`,
    /// `close_user`). Shard frames, sweeps, the drain broadcast and `close_all` reach it like any
    /// socket.
    pub fn register_guest(&self) -> Registration {
        let (conn, rx, shared) = self.insert(None);
        Registration {
            conn,
            rx,
            shared,
            evicted: 0,
        }
    }

    fn insert(&self, user: Option<u64>) -> (ConnRef, mpsc::Receiver<Bytes>, Arc<ConnShared>) {
        let shard_ix = self.next.fetch_add(1, Ordering::Relaxed) & self.mask;
        let (tx, rx) = mpsc::channel(self.queue_depth);
        let shared = Arc::new(ConnShared::new(self.now_s()));
        let entry = Entry {
            tx,
            shared: Arc::clone(&shared),
            user,
        };
        let conn = {
            let mut shard = lock(&self.shards[shard_ix as usize]);
            let slot_ix = match shard.free.pop() {
                Some(ix) => ix,
                None => {
                    shard.slots.push(Slot {
                        generation: 1,
                        entry: None,
                    });
                    u32::try_from(shard.slots.len() - 1).unwrap_or(u32::MAX)
                }
            };
            let slot = &mut shard.slots[slot_ix as usize];
            slot.entry = Some(entry);
            ConnRef {
                idx: (slot_ix << self.bits) | shard_ix,
                generation: slot.generation,
            }
        };
        self.live.fetch_add(1, Ordering::Relaxed);
        (conn, rx, shared)
    }

    /// Removes a socket. Its slot gets a new generation, so late frames for it are dropped.
    pub fn remove(&self, conn: ConnRef) {
        let (shard, slot_ix) = self.locate(conn);
        let user = {
            let mut shard = lock(shard);
            let Some(slot) = shard.slots.get_mut(slot_ix) else {
                return;
            };
            if slot.generation != conn.generation {
                return;
            }
            let Some(entry) = slot.entry.take() else {
                return;
            };
            slot.generation = slot.generation.wrapping_add(1).max(1);
            shard.free.push(u32::try_from(slot_ix).unwrap_or(u32::MAX));
            entry.user
        };
        self.live.fetch_sub(1, Ordering::Relaxed);
        let Some(user) = user else {
            return;
        };
        let mut users = lock(self.user_shard(user));
        if let Some(conns) = users.get_mut(&user) {
            conns.retain(|c| c.conn != conn);
            if conns.is_empty() {
                users.remove(&user);
            }
        }
    }

    fn with_entry<R>(&self, conn: ConnRef, f: impl FnOnce(&Entry) -> R) -> Option<R> {
        let (shard, slot_ix) = self.locate(conn);
        let shard = lock(shard);
        let slot = shard.slots.get(slot_ix)?;
        if slot.generation != conn.generation {
            return None;
        }
        slot.entry.as_ref().map(f)
    }

    /// Non-blocking enqueue, as a game shard does it.
    pub fn try_send(&self, conn: ConnRef, frame: &Bytes) -> Delivery {
        self.with_entry(conn, |e| e.offer(frame.clone(), self.queue_bytes))
            .unwrap_or(Delivery::Gone)
    }

    /// Asks the socket to close for `reason`; false when it is gone or already closing.
    pub fn close(&self, conn: ConnRef, reason: CloseReason) -> bool {
        self.with_entry(conn, |e| e.shared.request_close(reason))
            .unwrap_or(false)
    }

    /// Asks every socket of `user` to close for `reason`; how many it asked. The user index is
    /// copied first, so no registry lock is held while the sockets are woken.
    pub fn close_user(&self, user: u64, reason: CloseReason) -> usize {
        let sockets: Vec<Arc<ConnShared>> = lock(self.user_shard(user))
            .get(&user)
            .map(|c| c.iter().map(|c| Arc::clone(&c.shared)).collect())
            .unwrap_or_default();
        sockets
            .iter()
            .filter(|shared| shared.request_close(reason))
            .count()
    }

    /// Caches the game handle the shard gave `conn`.
    pub fn bind(&self, conn: ConnRef, game_id: u64, handle: GameHandle) {
        self.with_entry(conn, |e| e.shared.bind(game_id, handle));
    }

    /// See [`ConnShared::release_sub`].
    pub fn release_sub(&self, conn: ConnRef, game_id: u64) {
        self.with_entry(conn, |e| e.shared.release_sub(game_id));
    }

    /// The user's newest socket, the one a new game should address.
    pub fn newest_conn(&self, user: u64) -> Option<ConnRef> {
        lock(self.user_shard(user))
            .get(&user)
            .and_then(|c| c.last())
            .map(|c| c.conn)
    }

    /// All sockets of `user`, oldest first.
    pub fn conns_of(&self, user: u64) -> Vec<ConnRef> {
        lock(self.user_shard(user))
            .get(&user)
            .map(|c| c.iter().map(|c| c.conn).collect())
            .unwrap_or_default()
    }

    /// One sweep of registry shard `shard`: closes (4408) sockets silent for more than
    /// `max_silence_s`. Returns how many it asked to close.
    pub fn sweep(&self, shard: usize, max_silence_s: u32) -> usize {
        self.sweep_at(shard, self.now_s(), max_silence_s)
    }

    /// [`Registry::sweep`] at an explicit `now_s` (the unit of [`Registry::now_s`]).
    pub fn sweep_at(&self, shard: usize, now: u32, max_silence_s: u32) -> usize {
        let guard = lock(&self.shards[shard % self.shards.len()]);
        let mut closed = 0;
        for slot in &guard.slots {
            if let Some(e) = &slot.entry {
                let silent = now.saturating_sub(e.shared.last_seen_s.load(Ordering::Relaxed));
                if silent > max_silence_s && e.shared.request_close(CloseReason::Silent) {
                    closed += 1;
                }
            }
        }
        closed
    }

    fn for_each(&self, mut f: impl FnMut(ConnRef, &Entry)) {
        for (shard_ix, shard) in self.shards.iter().enumerate() {
            let guard = lock(shard);
            for (slot_ix, slot) in guard.slots.iter().enumerate() {
                if let Some(e) = &slot.entry {
                    let idx = (u32::try_from(slot_ix).unwrap_or(u32::MAX) << self.bits)
                        | u32::try_from(shard_ix).unwrap_or(0);
                    f(
                        ConnRef {
                            idx,
                            generation: slot.generation,
                        },
                        e,
                    );
                }
            }
        }
    }

    /// Queues a `reconnect` frame with an independent random delay in `0..=spread_ms` to every
    /// socket (a socket whose queue is full is skipped; it is closed right after anyway).
    /// Returns how many got one.
    pub fn broadcast_reconnect(&self, spread_ms: u32) -> usize {
        let mut rng = rand::rng();
        let mut buf = BytesMut::with_capacity(64);
        let mut sent = 0;
        self.for_each(|_, e| {
            buf.clear();
            wire::write_reconnect(&mut buf, rng.random_range(0..=spread_ms));
            if e.offer(Bytes::copy_from_slice(&buf), self.queue_bytes) == Delivery::Sent {
                sent += 1;
            }
        });
        sent
    }

    /// Asks every socket to close for `reason`.
    pub fn close_all(&self, reason: CloseReason) -> usize {
        let mut asked = 0;
        self.for_each(|_, e| {
            if e.shared.request_close(reason) {
                asked += 1;
            }
        });
        asked
    }
}

/// Delay spread of a drain: 150 ms per 1000 sockets, between 0.5 s and 15 s, so 100k sockets
/// reconnect over 15 s and a handful over half a second.
pub fn reconnect_spread_ms(sockets: usize) -> u32 {
    u32::try_from(sockets.saturating_mul(150) / 1000)
        .unwrap_or(u32::MAX)
        .clamp(500, 15_000)
}

/// Handler of the notices that are not the connection layer's own (`Created`, `Recovered`,
/// refusals, evictions): the lobby of a later slice listens here.
pub type NoticeHandler = Arc<dyn Fn(Notice) + Send + Sync>;

/// The [`ConnSink`] of a shard runner: frames go into the socket queues, `Bound` notices fill
/// the sockets' handle caches, everything else is forwarded to the [`NoticeHandler`].
pub struct RegistrySink {
    registry: Arc<Registry>,
    notices: NoticeHandler,
}

impl RegistrySink {
    pub fn new(registry: Arc<Registry>, notices: NoticeHandler) -> Self {
        Self { registry, notices }
    }
}

impl ConnSink for RegistrySink {
    fn try_send(&mut self, conn: ConnRef, frame: Bytes) -> Delivery {
        self.registry.try_send(conn, &frame)
    }

    fn overflow(&mut self, conn: ConnRef) {
        self.registry.close(conn, CloseReason::SlowConsumer);
    }

    fn notice(&mut self, notice: Notice) {
        match notice {
            Notice::Bound {
                conn,
                game_id,
                handle,
            } => self.registry.bind(conn, game_id, handle),
            Notice::SubRefused { conn, game_id } => self.registry.release_sub(conn, game_id),
            other => (self.notices)(other),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn registry(per_user: usize) -> Registry {
        Registry::new(4, 4, 1 << 20, per_user)
    }

    fn frame(text: &str) -> Bytes {
        Bytes::copy_from_slice(text.as_bytes())
    }

    #[test]
    fn released_subscriptions_are_handed_to_the_socket_once() {
        let r = registry(4);
        let a = r.register(1);
        assert!(a.shared.take_released().is_empty());
        r.release_sub(a.conn, 7);
        r.release_sub(a.conn, 8);
        assert_eq!(a.shared.take_released(), [7, 8]);
        assert!(a.shared.take_released().is_empty());
        let stale = a.conn;
        r.remove(stale);
        r.release_sub(stale, 9);
    }

    #[test]
    fn slots_are_reused_with_a_new_generation() {
        let r = registry(4);
        let a = r.register(1);
        let old = a.conn;
        assert_eq!(r.len(), 1);
        r.remove(old);
        assert_eq!(r.len(), 0);
        assert_eq!(r.try_send(old, &frame("x")), Delivery::Gone);
        // Sockets spread over shards; keep registering until the old slot is reused.
        let mut held = Vec::new();
        let mut reused = None;
        for _ in 0..8 {
            let b = r.register(2);
            if b.conn.idx == old.idx {
                reused = Some(b.conn);
            }
            held.push(b);
        }
        let reused = reused.expect("a slot is reused");
        assert_ne!(reused.generation, old.generation);
        assert_eq!(r.try_send(old, &frame("late frame")), Delivery::Gone);
        assert_eq!(r.try_send(reused, &frame("new")), Delivery::Sent);
        assert!(
            !r.close(old, CloseReason::Silent),
            "stale ref closes nothing"
        );
        r.remove(old);
        assert_eq!(r.try_send(reused, &frame("still there")), Delivery::Sent);
    }

    #[tokio::test]
    async fn bounded_queue_reports_full_and_gone() {
        let r = registry(4);
        let mut reg = r.register(1);
        for _ in 0..4 {
            assert_eq!(r.try_send(reg.conn, &frame("a")), Delivery::Sent);
        }
        assert_eq!(r.try_send(reg.conn, &frame("b")), Delivery::Full);
        assert_eq!(reg.rx.recv().await, Some(frame("a")));
        assert_eq!(r.try_send(reg.conn, &frame("c")), Delivery::Sent);
        drop(reg.rx);
        assert_eq!(r.try_send(reg.conn, &frame("d")), Delivery::Gone);
    }

    #[tokio::test]
    async fn the_queue_is_bounded_by_bytes_as_well_as_frames() {
        // 100 frames deep, 1,000 bytes: the byte cap bites first.
        let r = Registry::new(4, 100, 1_000, 4);
        let mut reg = r.register(1);
        let of = |n: usize| Bytes::from(vec![b' '; n]);
        assert_eq!(r.try_send(reg.conn, &of(400)), Delivery::Sent);
        assert_eq!(r.try_send(reg.conn, &of(400)), Delivery::Sent);
        assert_eq!(reg.shared.queued_bytes(), 800);
        assert_eq!(
            r.try_send(reg.conn, &of(400)),
            Delivery::Full,
            "1,200 bytes would pass the cap"
        );
        assert_eq!(
            reg.shared.queued_bytes(),
            800,
            "a refused frame is not charged"
        );
        assert_eq!(r.try_send(reg.conn, &of(200)), Delivery::Sent);
        // The socket task gives bytes back as it takes frames out.
        let first = reg.rx.recv().await.unwrap();
        reg.shared.frame_taken(first.len());
        assert_eq!(reg.shared.queued_bytes(), 600);
        assert_eq!(r.try_send(reg.conn, &of(400)), Delivery::Sent);
        // Draining the queue empties the count; then even a frame over the cap fits once
        // (a `full` is never refused for its own size).
        while let Ok(frame) = reg.rx.try_recv() {
            reg.shared.frame_taken(frame.len());
        }
        assert_eq!(reg.shared.queued_bytes(), 0);
        assert_eq!(r.try_send(reg.conn, &of(5_000)), Delivery::Sent);
        assert_eq!(r.try_send(reg.conn, &of(1)), Delivery::Full);
        // A closed queue gives the charge back too.
        let mut gone = r.register(2);
        gone.rx.close();
        assert_eq!(r.try_send(gone.conn, &of(10)), Delivery::Gone);
        assert_eq!(gone.shared.queued_bytes(), 0);
    }

    #[test]
    fn close_user_closes_every_socket_of_that_user_only() {
        let r = registry(4);
        let a = r.register(7);
        let b = r.register(7);
        let other = r.register(8);
        assert_eq!(r.close_user(7, CloseReason::Revoked), 2);
        assert_eq!(a.shared.close_reason(), Some(CloseReason::Revoked));
        assert_eq!(b.shared.close_reason(), Some(CloseReason::Revoked));
        assert!(other.shared.close_reason().is_none());
        assert_eq!(r.close_user(7, CloseReason::Revoked), 0, "already closing");
        assert_eq!(r.close_user(99, CloseReason::Revoked), 0, "no such user");
    }

    #[test]
    fn bound_shards_are_remembered_even_after_the_handle_is_forgotten() {
        let r = registry(4);
        let a = r.register(1);
        let handle = |shard, key| GameHandle {
            shard,
            key,
            generation: 1,
            game_id: 1,
        };
        r.bind(a.conn, 1, handle(5, 0));
        a.shared.forget(1);
        for g in 0..40u64 {
            r.bind(a.conn, 100 + g, handle(9, 1));
        }
        let mut set = ShardSet::default();
        a.shared.collect_bound_shards(&mut set);
        assert_eq!(set.iter().collect::<Vec<_>>(), vec![5, 9]);
    }

    #[test]
    fn guests_are_in_no_user_list_and_leave_cleanly() {
        let r = registry(1);
        let guests: Vec<_> = (0..5).map(|_| r.register_guest()).collect();
        assert!(guests.iter().all(|g| g.evicted == 0));
        assert_eq!(r.len(), 5);
        let player = r.register(7);
        assert_eq!(player.evicted, 0, "guests never count against a user's cap");
        assert_eq!(r.conns_of(7), vec![player.conn]);
        assert_eq!(r.close_user(7, CloseReason::Revoked), 1);
        assert!(guests.iter().all(|g| g.shared.close_reason().is_none()));
        assert_eq!(
            r.try_send(guests[0].conn, &Bytes::from_static(b"x")),
            Delivery::Sent,
            "shard frames reach a guest"
        );
        assert_eq!(
            r.close_all(CloseReason::Draining),
            5,
            "the guests; the revoked player is closing already"
        );
        for g in &guests {
            r.remove(g.conn);
        }
        r.remove(player.conn);
        assert!(r.is_empty());
        assert!(r.users.iter().all(|u| lock(u).is_empty()));
    }

    #[test]
    fn shard_set_tracks_any_shard_index() {
        let mut set = ShardSet::default();
        assert_eq!(set.iter().count(), 0);
        for s in [0, 5, 63, 64, 200, 5] {
            set.insert(s);
        }
        assert_eq!(set.iter().collect::<Vec<_>>(), vec![0, 5, 63, 64, 200]);
    }

    #[test]
    fn per_user_cap_spares_a_socket_that_is_in_a_game() {
        let r = registry(2);
        let playing = r.register(7);
        let idle = r.register(7);
        r.bind(
            playing.conn,
            1,
            GameHandle {
                shard: 0,
                key: 0,
                generation: 1,
                game_id: 1,
            },
        );
        let newest = r.register(7);
        assert_eq!(newest.evicted, 1);
        assert!(
            playing.shared.close_reason().is_none(),
            "the game socket stays"
        );
        assert_eq!(idle.shared.close_reason(), Some(CloseReason::Replaced));
        // When every older socket is in a game the oldest of them goes.
        r.bind(
            newest.conn,
            2,
            GameHandle {
                shard: 0,
                key: 1,
                generation: 1,
                game_id: 2,
            },
        );
        let fourth = r.register(7);
        assert_eq!(playing.shared.close_reason(), Some(CloseReason::Replaced));
        assert!(fourth.shared.close_reason().is_none());
        assert_eq!(r.conns_of(7), vec![newest.conn, fourth.conn]);
    }

    #[test]
    fn per_user_cap_closes_the_oldest_with_replaced() {
        let r = registry(2);
        let a = r.register(7);
        let b = r.register(7);
        assert_eq!((a.evicted, b.evicted), (0, 0));
        assert!(a.shared.close_reason().is_none());
        let c = r.register(7);
        assert_eq!(c.evicted, 1);
        assert_eq!(a.shared.close_reason(), Some(CloseReason::Replaced));
        assert!(b.shared.close_reason().is_none());
        assert_eq!(r.newest_conn(7), Some(c.conn));
        assert_eq!(r.conns_of(7), vec![b.conn, c.conn]);
        // Another user is not counted.
        let d = r.register(8);
        assert_eq!(d.evicted, 0);
        assert_eq!(r.newest_conn(8), Some(d.conn));
        r.remove(b.conn);
        r.remove(c.conn);
        assert_eq!(r.newest_conn(7), None);
    }

    #[test]
    fn close_is_first_wins() {
        let r = registry(4);
        let a = r.register(1);
        assert!(r.close(a.conn, CloseReason::SlowConsumer));
        assert!(!r.close(a.conn, CloseReason::Silent));
        assert_eq!(a.shared.close_reason(), Some(CloseReason::SlowConsumer));
    }

    #[tokio::test]
    async fn a_close_request_wakes_the_waiter_even_when_it_came_first() {
        let r = registry(4);
        let a = r.register(1);
        r.close(a.conn, CloseReason::Replaced);
        assert_eq!(a.shared.closed().await, CloseReason::Replaced);
        let b = r.register(2);
        let shared = Arc::clone(&b.shared);
        let waiter = tokio::spawn(async move { shared.closed().await });
        tokio::task::yield_now().await;
        r.close(b.conn, CloseReason::Draining);
        assert_eq!(waiter.await.unwrap(), CloseReason::Draining);
    }

    #[test]
    fn sweeper_closes_only_silent_sockets() {
        let r = registry(4);
        let quiet = r.register(1);
        let chatty = r.register(2);
        chatty.shared.touch(100);
        let closed: usize = (0..r.shard_count()).map(|s| r.sweep_at(s, 100, 30)).sum();
        assert_eq!(closed, 1);
        assert_eq!(quiet.shared.close_reason(), Some(CloseReason::Silent));
        assert!(chatty.shared.close_reason().is_none());
        let again: usize = (0..r.shard_count()).map(|s| r.sweep_at(s, 100, 30)).sum();
        assert_eq!(again, 0, "already closing");
    }

    #[test]
    fn handle_cache_binds_replaces_and_forgets() {
        let r = registry(4);
        let a = r.register(1);
        let h = |key| GameHandle {
            shard: 3,
            key,
            generation: 1,
            game_id: 10,
        };
        assert!(!a.shared.in_game());
        r.bind(a.conn, 10, h(1));
        assert_eq!(a.shared.handle(10), Some(h(1)));
        r.bind(a.conn, 10, h(2));
        assert_eq!(a.shared.handle(10), Some(h(2)));
        for g in 0..40u64 {
            r.bind(a.conn, 100 + g, h(5));
        }
        assert_eq!(a.shared.handle(10), None, "oldest entries are forgotten");
        assert!(a.shared.handle(139).is_some());
        assert!(
            a.shared.handle(107).is_none() && a.shared.handle(108).is_some(),
            "the cache keeps the newest 32"
        );
        a.shared.forget(139);
        assert!(a.shared.handle(139).is_none());
        // Binding a dead socket is a no-op.
        r.remove(a.conn);
        r.bind(a.conn, 1, h(1));
    }

    #[tokio::test]
    async fn broadcast_and_close_all() {
        let r = registry(4);
        let mut regs: Vec<_> = (0..5).map(|u| r.register(u)).collect();
        assert_eq!(r.broadcast_reconnect(1_000), 5);
        for reg in &mut regs {
            let f = reg.rx.recv().await.unwrap();
            let v: serde_json::Value = serde_json::from_slice(&f).unwrap();
            assert_eq!(v["t"], "reconnect");
            assert!(v["d"]["after_ms"].as_u64().unwrap() <= 1_000);
        }
        assert_eq!(r.close_all(CloseReason::Draining), 5);
        assert_eq!(r.close_all(CloseReason::Draining), 0);
        assert!(
            regs.iter()
                .all(|g| g.shared.close_reason() == Some(CloseReason::Draining))
        );
    }

    #[test]
    fn spread_scales_with_socket_count() {
        assert_eq!(reconnect_spread_ms(0), 500);
        assert_eq!(reconnect_spread_ms(1_000), 500);
        assert_eq!(reconnect_spread_ms(20_000), 3_000);
        assert_eq!(reconnect_spread_ms(100_000), 15_000);
        assert_eq!(reconnect_spread_ms(10_000_000), 15_000);
    }

    #[test]
    fn sink_delivers_binds_and_forwards_other_notices() {
        use crate::shard::Refusal;
        let registry = Arc::new(registry(4));
        let seen = Arc::new(Mutex::new(Vec::new()));
        let handler: NoticeHandler = {
            let seen = Arc::clone(&seen);
            Arc::new(move |n| lock(&seen).push(format!("{n:?}")))
        };
        let mut sink = RegistrySink::new(Arc::clone(&registry), handler);
        let reg = registry.register(1);
        assert_eq!(sink.try_send(reg.conn, frame("x")), Delivery::Sent);
        let handle = GameHandle {
            shard: 1,
            key: 2,
            generation: 3,
            game_id: 9,
        };
        sink.notice(Notice::Bound {
            conn: reg.conn,
            game_id: 9,
            handle,
        });
        sink.notice(Notice::CreateRefused {
            game_id: 9,
            why: Refusal::Draining,
        });
        assert_eq!(reg.shared.handle(9), Some(handle));
        assert_eq!(lock(&seen).len(), 1, "Bound is the layer's own");
        sink.overflow(reg.conn);
        assert_eq!(reg.shared.close_reason(), Some(CloseReason::SlowConsumer));
    }
}
