//! A log-linear latency histogram (four buckets per power of two) over microseconds, lock free,
//! with the exact maximum. Percentiles are bucket upper bounds, so at most about 19 % high.

use std::sync::atomic::{AtomicU64, Ordering::Relaxed};
use std::time::Duration;

use serde::{Deserialize, Serialize};

const BUCKETS: usize = 160;

pub struct Hist {
    buckets: [AtomicU64; BUCKETS],
    max_us: AtomicU64,
    sum_us: AtomicU64,
}

impl Default for Hist {
    fn default() -> Self {
        Self::new()
    }
}

/// Milliseconds, as written to the report.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct Percentiles {
    pub count: u64,
    pub mean_ms: f64,
    pub p50_ms: f64,
    pub p95_ms: f64,
    pub p99_ms: f64,
    pub max_ms: f64,
}

impl Hist {
    pub fn new() -> Self {
        Self {
            buckets: std::array::from_fn(|_| AtomicU64::new(0)),
            max_us: AtomicU64::new(0),
            sum_us: AtomicU64::new(0),
        }
    }

    fn index(us: u64) -> usize {
        if us < 4 {
            return us as usize;
        }
        let msb = 63 - us.leading_zeros();
        (4 * (u64::from(msb) - 1) + ((us >> (msb - 2)) & 3)) as usize
    }

    fn upper_bound_us(index: usize) -> u64 {
        if index < 4 {
            return index as u64;
        }
        let shift = index as u32 / 4 - 1;
        ((4 + index as u64 % 4) << shift) + (1 << shift) - 1
    }

    pub fn record(&self, elapsed: Duration) {
        let us = u64::try_from(elapsed.as_micros()).unwrap_or(u64::MAX);
        self.buckets[Self::index(us).min(BUCKETS - 1)].fetch_add(1, Relaxed);
        self.max_us.fetch_max(us, Relaxed);
        self.sum_us.fetch_add(us, Relaxed);
    }

    fn quantile_ms(&self, counts: &[u64], total: u64, q: f64) -> f64 {
        let target = ((total as f64) * q).ceil().max(1.0) as u64;
        let mut seen = 0;
        for (index, count) in counts.iter().enumerate() {
            seen += count;
            if seen >= target {
                let bound = Self::upper_bound_us(index).min(self.max_us.load(Relaxed));
                return bound as f64 / 1000.0;
            }
        }
        0.0
    }

    pub fn summary(&self) -> Percentiles {
        let counts: Vec<u64> = self.buckets.iter().map(|b| b.load(Relaxed)).collect();
        let total: u64 = counts.iter().sum();
        if total == 0 {
            return Percentiles::default();
        }
        Percentiles {
            count: total,
            mean_ms: self.sum_us.load(Relaxed) as f64 / total as f64 / 1000.0,
            p50_ms: self.quantile_ms(&counts, total, 0.50),
            p95_ms: self.quantile_ms(&counts, total, 0.95),
            p99_ms: self.quantile_ms(&counts, total, 0.99),
            max_ms: self.max_us.load(Relaxed) as f64 / 1000.0,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn percentiles_are_ordered_and_bounded_by_the_max() {
        let hist = Hist::new();
        for ms in 1..=100 {
            hist.record(Duration::from_millis(ms));
        }
        let s = hist.summary();
        assert_eq!(s.count, 100);
        assert!(s.p50_ms >= 50.0 && s.p50_ms <= 62.0, "{s:?}");
        assert!(s.p50_ms <= s.p95_ms && s.p95_ms <= s.p99_ms && s.p99_ms <= s.max_ms);
        assert_eq!(s.max_ms, 100.0);
        assert_eq!(Hist::new().summary(), Percentiles::default());
    }
}
