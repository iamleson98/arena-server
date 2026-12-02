//! Integer token bucket used for per-socket message limits and per-network connection limits.
//!
//! Time is a caller-supplied monotonic millisecond counter, so the bucket is a pure value that
//! tests drive by hand. Tokens are kept in thousandths so refill is exact for any rate.

const MILLI: u64 = 1000;

#[derive(Clone, Copy, Debug)]
pub struct TokenBucket {
    /// Capacity in milli-tokens.
    capacity: u64,
    /// Milli-tokens added per millisecond, that is tokens per second.
    rate_per_s: u64,
    tokens: u64,
    last_ms: u64,
}

impl TokenBucket {
    /// A full bucket holding `burst` tokens that refills at `rate_per_s` tokens a second.
    /// Both are clamped to at least 1.
    pub fn new(rate_per_s: u32, burst: u32, now_ms: u64) -> Self {
        let capacity = u64::from(burst.max(1)) * MILLI;
        Self {
            capacity,
            rate_per_s: u64::from(rate_per_s.max(1)),
            tokens: capacity,
            last_ms: now_ms,
        }
    }

    fn refill(&mut self, now_ms: u64) {
        let elapsed = now_ms.saturating_sub(self.last_ms);
        self.last_ms = self.last_ms.max(now_ms);
        self.tokens = self
            .tokens
            .saturating_add(elapsed.saturating_mul(self.rate_per_s))
            .min(self.capacity);
    }

    /// Changes the rate and burst of a live bucket (the boot-time storm window ends). Tokens
    /// above the new capacity are lost; the bucket is not refilled.
    pub fn retune(&mut self, rate_per_s: u32, burst: u32) {
        self.capacity = u64::from(burst.max(1)) * MILLI;
        self.rate_per_s = u64::from(rate_per_s.max(1));
        self.tokens = self.tokens.min(self.capacity);
    }

    /// Takes one token if there is one.
    pub fn allow(&mut self, now_ms: u64) -> bool {
        self.refill(now_ms);
        if self.tokens >= MILLI {
            self.tokens -= MILLI;
            true
        } else {
            false
        }
    }

    /// True when the bucket would be full at `now_ms`: dropping it loses nothing.
    pub fn is_idle(&self, now_ms: u64) -> bool {
        let elapsed = now_ms.saturating_sub(self.last_ms);
        self.tokens
            .saturating_add(elapsed.saturating_mul(self.rate_per_s))
            >= self.capacity
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn burst_then_steady_rate() {
        let mut b = TokenBucket::new(20, 40, 0);
        for _ in 0..40 {
            assert!(b.allow(0));
        }
        assert!(!b.allow(0), "burst spent");
        // 20 per second: one token per 50 ms.
        assert!(!b.allow(49));
        assert!(b.allow(50));
        assert!(!b.allow(50));
        // A long pause refills to the burst, never beyond.
        for _ in 0..40 {
            assert!(b.allow(60_000));
        }
        assert!(!b.allow(60_000));
    }

    #[test]
    fn chat_bucket_allows_three_then_one_a_second() {
        let mut b = TokenBucket::new(1, 3, 1_000);
        assert!(b.allow(1_000) && b.allow(1_000) && b.allow(1_000));
        assert!(!b.allow(1_000));
        assert!(!b.allow(1_999));
        assert!(b.allow(2_000));
        assert!(!b.allow(2_500));
    }

    #[test]
    fn time_going_backwards_never_refills_or_panics() {
        let mut b = TokenBucket::new(10, 2, 10_000);
        assert!(b.allow(10_000) && b.allow(10_000));
        assert!(!b.allow(5_000));
        assert!(!b.allow(0));
        assert!(b.allow(10_100));
    }

    #[test]
    fn idle_means_full() {
        let mut b = TokenBucket::new(20, 40, 0);
        assert!(b.is_idle(0));
        assert!(b.allow(0));
        assert!(!b.is_idle(0));
        assert!(b.is_idle(50));
    }

    #[test]
    fn retune_changes_rate_and_capacity_without_refilling() {
        let mut b = TokenBucket::new(5, 10, 0);
        b.retune(1, 2);
        assert!(
            b.allow(0) && b.allow(0),
            "tokens above the new capacity are dropped"
        );
        assert!(!b.allow(0));
        assert!(!b.allow(999));
        assert!(b.allow(1_000), "the new rate applies");
        // Growing the capacity does not hand out tokens that were not earned.
        b.retune(1, 100);
        assert!(!b.allow(1_000));
    }

    #[test]
    fn zero_arguments_are_clamped() {
        let mut b = TokenBucket::new(0, 0, 0);
        assert!(b.allow(0));
        assert!(!b.allow(0));
        assert!(b.allow(1_000));
    }
}
