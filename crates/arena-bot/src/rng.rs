//! Deterministic randomness. Every choice in a scenario is a pure function of the run seed and
//! a few labels (game id, ply, user), so two runs with one seed make the same plans, the same
//! move choices and the same think times; only the network decides the timing.

fn splitmix(mut x: u64) -> u64 {
    x = x.wrapping_add(0x9e37_79b9_7f4a_7c15);
    x = (x ^ (x >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
    x = (x ^ (x >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
    x ^ (x >> 31)
}

/// A hash of the seed and two labels.
pub fn mix(seed: u64, a: u64, b: u64) -> u64 {
    splitmix(splitmix(seed ^ splitmix(a)) ^ b)
}

/// A hash of a text label (a game id) into the seed's stream.
pub fn mix_text(seed: u64, text: &str, b: u64) -> u64 {
    let folded = text.bytes().fold(0xcbf2_9ce4_8422_2325_u64, |h, c| {
        (h ^ u64::from(c)).wrapping_mul(0x0100_0000_01b3)
    });
    mix(seed, folded, b)
}

/// A small stream generator (SplitMix64).
#[derive(Clone, Debug)]
pub struct Rng(u64);

impl Rng {
    pub fn new(seed: u64) -> Self {
        Self(seed)
    }

    pub fn next_u64(&mut self) -> u64 {
        self.0 = self.0.wrapping_add(0x9e37_79b9_7f4a_7c15);
        splitmix(self.0)
    }

    /// Uniform in `[0, 1)`.
    pub fn unit(&mut self) -> f64 {
        (self.next_u64() >> 11) as f64 / (1u64 << 53) as f64
    }

    /// Uniform in `0..n` (`n > 0`).
    pub fn below(&mut self, n: usize) -> usize {
        (self.next_u64() % n.max(1) as u64) as usize
    }

    /// Uniform in `lo..=hi`.
    pub fn range(&mut self, lo: u64, hi: u64) -> u64 {
        lo + self.next_u64() % (hi - lo + 1).max(1)
    }

    pub fn chance(&mut self, p: f64) -> bool {
        self.unit() < p
    }

    /// A log-normal sample with the given median and shape (`sigma` of the underlying normal).
    pub fn lognormal(&mut self, median: f64, sigma: f64) -> f64 {
        let (u1, u2) = (self.unit().max(f64::MIN_POSITIVE), self.unit());
        let normal = (-2.0 * u1.ln()).sqrt() * (std::f64::consts::TAU * u2).cos();
        median * (sigma * normal).exp()
    }

    /// An index drawn with the given weights (all zero: index 0).
    pub fn weighted(&mut self, weights: &[f64]) -> usize {
        let total: f64 = weights.iter().sum();
        if total <= 0.0 {
            return 0;
        }
        let mut pick = self.unit() * total;
        for (index, weight) in weights.iter().enumerate() {
            if pick < *weight {
                return index;
            }
            pick -= weight;
        }
        weights.len() - 1
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn streams_are_deterministic_and_seed_dependent() {
        let (mut a, mut b) = (Rng::new(mix(7, 1, 2)), Rng::new(mix(7, 1, 2)));
        assert_eq!(a.next_u64(), b.next_u64());
        assert_ne!(mix(7, 1, 2), mix(8, 1, 2));
        assert_ne!(mix_text(7, "abc", 0), mix_text(7, "abd", 0));
    }

    #[test]
    fn lognormal_median_is_close() {
        let mut rng = Rng::new(42);
        let mut xs: Vec<f64> = (0..20_001).map(|_| rng.lognormal(100.0, 0.6)).collect();
        xs.sort_by(f64::total_cmp);
        assert!((xs[10_000] - 100.0).abs() < 8.0, "{}", xs[10_000]);
    }

    #[test]
    fn weighted_respects_zero_weights() {
        let mut rng = Rng::new(1);
        assert!((0..200).all(|_| rng.weighted(&[0.0, 1.0, 0.0]) == 1));
    }
}
