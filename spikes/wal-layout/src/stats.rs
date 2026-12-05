//! Percentiles and the one-line `RESULT` output.

use std::{fmt::Display, time::Duration};

#[derive(Clone, Copy, Default)]
pub struct Dist {
    pub p50: Duration,
    pub p99: Duration,
    pub max: Duration,
}

impl Dist {
    pub fn of(mut values: Vec<Duration>) -> Self {
        values.sort_unstable();
        let at = |q: f64| {
            values
                .get(((values.len() as f64 * q) as usize).min(values.len().saturating_sub(1)))
                .copied()
        };
        Self {
            p50: at(0.50).unwrap_or_default(),
            p99: at(0.99).unwrap_or_default(),
            max: at(1.0).unwrap_or_default(),
        }
    }
}

pub fn ms(d: Duration) -> String {
    format!("{:.1}", d.as_secs_f64() * 1000.0)
}

/// `key=value` pairs printed as a single greppable `RESULT` line.
#[derive(Default)]
pub struct Results(Vec<String>);

impl Results {
    pub fn add(&mut self, key: &str, value: impl Display) {
        self.0.push(format!("{key}={value}"));
    }

    pub fn add_dist(&mut self, key: &str, dist: Dist) {
        self.add(&format!("{key}_p50_ms"), ms(dist.p50));
        self.add(&format!("{key}_p99_ms"), ms(dist.p99));
        self.add(&format!("{key}_max_ms"), ms(dist.max));
    }

    pub fn print(&self) {
        println!("RESULT {}", self.0.join(" "));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn percentiles_of_one_to_hundred() {
        let dist = Dist::of((1..=100).map(Duration::from_millis).collect());
        assert_eq!(dist.p50, Duration::from_millis(51));
        assert_eq!(dist.p99, Duration::from_millis(100));
        assert_eq!(dist.max, Duration::from_millis(100));
    }

    #[test]
    fn empty_input_is_zero() {
        assert_eq!(Dist::of(Vec::new()).max, Duration::ZERO);
    }
}
