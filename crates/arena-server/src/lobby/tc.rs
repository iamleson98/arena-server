//! Time controls and rating categories ("perfs") of the lobby.

/// Shortest initial time a lobby game may have, in seconds.
pub const MIN_INITIAL_S: u32 = 15;
/// Longest initial time (3 hours), in seconds.
pub const MAX_INITIAL_S: u32 = 3 * 3600;
/// Longest increment, in seconds.
pub const MAX_INC_S: u32 = 180;

/// Rating category of a game, by the estimated duration `initial + 40 * increment` (lichess
/// thresholds: under 30 s, 180 s, 480 s, 1500 s). The code is stored in the game header and
/// keys the rating rows.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
#[repr(u8)]
pub enum Perf {
    UltraBullet = 1,
    Bullet = 2,
    Blitz = 3,
    Rapid = 4,
    Classical = 5,
}

impl Perf {
    pub const ALL: [Perf; 5] = [
        Perf::UltraBullet,
        Perf::Bullet,
        Perf::Blitz,
        Perf::Rapid,
        Perf::Classical,
    ];

    pub const fn code(self) -> u8 {
        self as u8
    }

    pub fn from_code(code: u8) -> Option<Self> {
        Self::ALL.into_iter().find(|p| p.code() == code)
    }

    pub const fn name(self) -> &'static str {
        match self {
            Perf::UltraBullet => "ultrabullet",
            Perf::Bullet => "bullet",
            Perf::Blitz => "blitz",
            Perf::Rapid => "rapid",
            Perf::Classical => "classical",
        }
    }

    pub fn from_name(name: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|p| p.name() == name)
    }
}

/// An allowed time control: initial `15 s..=3 h`, increment `0..=180 s`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct TimeControl {
    initial_s: u32,
    inc_s: u32,
}

impl TimeControl {
    pub fn new(initial_s: u32, inc_s: u32) -> Option<Self> {
        ((MIN_INITIAL_S..=MAX_INITIAL_S).contains(&initial_s) && inc_s <= MAX_INC_S)
            .then_some(Self { initial_s, inc_s })
    }

    pub fn initial_s(self) -> u32 {
        self.initial_s
    }

    pub fn inc_s(self) -> u32 {
        self.inc_s
    }

    /// Centiseconds, as the game header stores them.
    pub fn initial_cs(self) -> u32 {
        self.initial_s * 100
    }

    pub fn increment_cs(self) -> u32 {
        self.inc_s * 100
    }

    /// Estimated duration in seconds: `initial + 40 * increment`.
    pub fn estimated_s(self) -> u32 {
        self.initial_s + 40 * self.inc_s
    }

    pub fn perf(self) -> Perf {
        match self.estimated_s() {
            0..30 => Perf::UltraBullet,
            30..180 => Perf::Bullet,
            180..480 => Perf::Blitz,
            480..1500 => Perf::Rapid,
            _ => Perf::Classical,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_range_is_enforced_at_both_ends() {
        assert!(TimeControl::new(14, 0).is_none());
        assert!(TimeControl::new(15, 0).is_some());
        assert!(TimeControl::new(10_800, 180).is_some());
        assert!(TimeControl::new(10_801, 0).is_none());
        assert!(TimeControl::new(60, 181).is_none());
        assert!(TimeControl::new(u32::MAX, u32::MAX).is_none());
    }

    #[test]
    fn categories_follow_initial_plus_forty_increments() {
        let perf = |t, i| TimeControl::new(t, i).unwrap().perf();
        assert_eq!(perf(15, 0), Perf::UltraBullet);
        assert_eq!(perf(29, 0), Perf::UltraBullet);
        assert_eq!(perf(30, 0), Perf::Bullet);
        assert_eq!(perf(60, 1), Perf::Bullet);
        assert_eq!(perf(120, 1), Perf::Bullet);
        assert_eq!(perf(180, 0), Perf::Blitz);
        assert_eq!(perf(180, 2), Perf::Blitz);
        assert_eq!(perf(300, 3), Perf::Blitz, "300 + 120 = 420");
        assert_eq!(perf(300, 5), Perf::Rapid, "300 + 200 = 500");
        assert_eq!(perf(600, 0), Perf::Rapid);
        assert_eq!(perf(900, 10), Perf::Rapid, "900 + 400 = 1300");
        assert_eq!(perf(900, 16), Perf::Classical, "900 + 640 = 1540");
        assert_eq!(perf(1500, 0), Perf::Classical);
        assert_eq!(TimeControl::new(180, 0).unwrap().initial_cs(), 18_000);
        assert_eq!(TimeControl::new(180, 2).unwrap().increment_cs(), 200);
    }

    #[test]
    fn perf_codes_and_names_round_trip() {
        for perf in Perf::ALL {
            assert_eq!(Perf::from_code(perf.code()), Some(perf));
            assert_eq!(Perf::from_name(perf.name()), Some(perf));
        }
        assert_eq!(Perf::from_code(0), None);
        assert_eq!(Perf::from_name("chess960"), None);
    }
}
