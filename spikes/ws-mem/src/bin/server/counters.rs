use std::sync::atomic::{AtomicU64, Ordering::Relaxed};

/// Monotonic process-wide counters, printed by the stats task.
#[derive(Default)]
pub struct Counters {
    pub accepted: AtomicU64,
    pub accept_errors: AtomicU64,
    pub tls_done: AtomicU64,
    pub tls_failed: AtomicU64,
    pub http_failed: AtomicU64,
    pub upgraded: AtomicU64,
    pub closed: AtomicU64,
    pub frames_in: AtomicU64,
    pub frames_out: AtomicU64,
    /// Fan-out frames written to a socket (not heartbeat answers).
    pub delivered: AtomicU64,
    pub fanout_sent: AtomicU64,
    pub fanout_full: AtomicU64,
    pub swept: AtomicU64,
}

impl Counters {
    pub fn inc(counter: &AtomicU64) {
        counter.fetch_add(1, Relaxed);
    }

    pub fn open(&self) -> u64 {
        self.upgraded
            .load(Relaxed)
            .saturating_sub(self.closed.load(Relaxed))
    }
}
