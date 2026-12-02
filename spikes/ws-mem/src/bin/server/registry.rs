use std::collections::HashMap;
use std::sync::Arc;
use std::sync::Mutex;
use std::sync::atomic::{AtomicU32, AtomicU64, Ordering::Relaxed};
use std::time::Instant;

use bytes::Bytes;
use tokio::sync::mpsc;
use tokio::sync::mpsc::error::TrySendError;

/// Outbound queue depth per socket (ARCHITECTURE section 3).
const QUEUE_DEPTH: usize = 128;

struct Entry {
    tx: mpsc::Sender<Bytes>,
    last_seen: Arc<AtomicU32>,
}

/// What `try_send` did with a frame.
pub enum Delivery {
    Sent,
    /// The queue was full; the entry was removed, which closes the socket.
    Full,
    Missing,
}

/// What a socket task keeps after registering: its id, the receiving end of its queue and the
/// heartbeat stamp it refreshes on every inbound frame.
pub struct Registration {
    pub id: u64,
    pub rx: mpsc::Receiver<Bytes>,
    pub last_seen: Arc<AtomicU32>,
}

/// Sharded socket registry. The registry owns the only sender of every queue, so removing an
/// entry (sweeper, queue full) closes the queue and the socket task ends. No per-socket timer.
pub struct Registry {
    shards: Box<[Mutex<HashMap<u64, Entry>>]>,
    next_id: AtomicU64,
    epoch: Instant,
}

impl Registry {
    pub fn new(shards: usize) -> Self {
        Self {
            shards: (0..shards).map(|_| Mutex::new(HashMap::new())).collect(),
            next_id: AtomicU64::new(0),
            epoch: Instant::now(),
        }
    }

    pub fn shard_count(&self) -> usize {
        self.shards.len()
    }

    /// Seconds since the registry was created; the unit of `last_seen`.
    pub fn now_s(&self) -> u32 {
        u32::try_from(self.epoch.elapsed().as_secs()).unwrap_or(u32::MAX)
    }

    /// One more than the largest id ever issued.
    pub fn id_horizon(&self) -> u64 {
        self.next_id.load(Relaxed)
    }

    fn shard(&self, id: u64) -> &Mutex<HashMap<u64, Entry>> {
        &self.shards[(id % self.shards.len() as u64) as usize]
    }

    pub fn register(&self) -> Registration {
        let id = self.next_id.fetch_add(1, Relaxed);
        let (tx, rx) = mpsc::channel(QUEUE_DEPTH);
        let last_seen = Arc::new(AtomicU32::new(self.now_s()));
        let entry = Entry {
            tx,
            last_seen: Arc::clone(&last_seen),
        };
        self.shard(id)
            .lock()
            .expect("registry shard poisoned")
            .insert(id, entry);
        Registration { id, rx, last_seen }
    }

    pub fn remove(&self, id: u64) {
        self.shard(id)
            .lock()
            .expect("registry shard poisoned")
            .remove(&id);
    }

    /// Non-blocking enqueue, as the game shard does it. A full queue removes the entry.
    pub fn try_send(&self, id: u64, frame: &Bytes) -> Delivery {
        let mut shard = self.shard(id).lock().expect("registry shard poisoned");
        let Some(entry) = shard.get(&id) else {
            return Delivery::Missing;
        };
        match entry.tx.try_send(frame.clone()) {
            Ok(()) => Delivery::Sent,
            Err(TrySendError::Full(_)) => {
                shard.remove(&id);
                Delivery::Full
            }
            Err(TrySendError::Closed(_)) => Delivery::Missing,
        }
    }

    /// Removes entries silent for more than `max_silence_s`; returns how many.
    pub fn sweep(&self, shard: usize, max_silence_s: u32) -> usize {
        let now = self.now_s();
        let mut entries = self.shards[shard].lock().expect("registry shard poisoned");
        let before = entries.len();
        entries.retain(|_, e| now.saturating_sub(e.last_seen.load(Relaxed)) <= max_silence_s);
        before - entries.len()
    }
}
