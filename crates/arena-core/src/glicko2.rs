//! Glicko-2 rating arithmetic (Glickman, 2013) for single games.
//!
//! Each game is its own rating period. Before a game both sides' RD is inflated for the time
//! since their last game, where one rating period is [`PERIOD_MS`] (lila's
//! `ratingPeriodsPerDay = 0.21436`, about 4.67 days; fractional periods allowed). Both updates
//! of a game are computed from the two pre-game ratings, so they are symmetric. All functions
//! are pure. [`update`] validates its inputs and returns a [`RatingError`] instead of ever
//! storing a NaN or an out-of-range value.

use thiserror::Error;

/// Glicko-2 system constant.
pub const TAU: f64 = 0.75;
/// Lowest RD ever stored.
pub const RD_MIN: f64 = 45.0;
/// Highest RD ever stored (also the RD of a new player).
pub const RD_MAX: f64 = 500.0;
/// Lowest displayed rating.
pub const RATING_FLOOR: f64 = 400.0;
/// A rating is provisional while its RD is above this.
pub const PROVISIONAL_RD: f64 = 110.0;
/// Volatility of a new player.
pub const DEFAULT_SIGMA: f64 = 0.06;
/// Volatility ceiling applied to stored ratings.
pub const MAX_SIGMA: f64 = 0.1;
/// Display rating of a new player.
pub const DEFAULT_RATING: f64 = 1500.0;
/// Highest stored and displayed rating.
pub const RATING_MAX: f64 = 4000.0;
/// One rating period in milliseconds: one day divided by lila's `ratingPeriodsPerDay = 0.21436`
/// (`modules/rating/src/main/Glicko.scala`, read 2026-12-02; see D-15).
pub const PERIOD_MS: u64 = 403_060_272;

/// Why a rating could not be updated; nothing is stored in that case.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Error)]
pub enum RatingError {
    #[error("rating field {0} is not a finite number")]
    NotFinite(&'static str),
    #[error("rating field {0} is outside its allowed range")]
    OutOfRange(&'static str),
}

const SCALE: f64 = 173.7178;
const EPSILON: f64 = 1e-6;
const MAX_ITERATIONS: u32 = 100;

/// Stored rating of one user in one perf (`rating` table row).
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Rating {
    /// Rating on the display scale (1500 centred).
    pub mu_display: f64,
    /// Rating deviation on the display scale.
    pub rd: f64,
    /// Volatility.
    pub sigma: f64,
    /// Number of rated games played.
    pub nb: u32,
    /// UTC ms of the last rated game (0 for a new player).
    pub last_ms: u64,
}

impl Rating {
    /// A new player's rating.
    pub fn initial() -> Self {
        Self {
            mu_display: DEFAULT_RATING,
            rd: RD_MAX,
            sigma: DEFAULT_SIGMA,
            nb: 0,
            last_ms: 0,
        }
    }

    /// Internal-scale rating (mu).
    pub fn mu(&self) -> f64 {
        (self.mu_display - DEFAULT_RATING) / SCALE
    }

    /// Internal-scale deviation (phi).
    pub fn phi(&self) -> f64 {
        self.rd / SCALE
    }

    /// Display rating rounded to an integer.
    pub fn display(&self) -> i16 {
        // Clamped, so the cast cannot truncate.
        self.mu_display.round().clamp(RATING_FLOOR, RATING_MAX) as i16
    }

    /// RD rounded to an integer.
    pub fn rd_display(&self) -> u16 {
        self.rd.round().clamp(0.0, RD_MAX) as u16
    }

    /// Whether the rating is still provisional.
    pub fn is_provisional(&self) -> bool {
        self.rd > PROVISIONAL_RD
    }

    /// Checks that every field is finite and inside the stored range: rating in
    /// `RATING_FLOOR..=RATING_MAX`, `0 < rd <= RD_MAX`, `0 < sigma <= MAX_SIGMA`.
    pub fn validate(&self) -> Result<(), RatingError> {
        for (name, value) in [
            ("rating", self.mu_display),
            ("rd", self.rd),
            ("sigma", self.sigma),
        ] {
            if !value.is_finite() {
                return Err(RatingError::NotFinite(name));
            }
        }
        if !(RATING_FLOOR..=RATING_MAX).contains(&self.mu_display) {
            return Err(RatingError::OutOfRange("rating"));
        }
        if !(self.rd > 0.0 && self.rd <= RD_MAX) {
            return Err(RatingError::OutOfRange("rd"));
        }
        if !(self.sigma > 0.0 && self.sigma <= MAX_SIGMA) {
            return Err(RatingError::OutOfRange("sigma"));
        }
        Ok(())
    }

    /// This rating with its RD inflated for the time elapsed up to `now_ms`
    /// (`phi' = sqrt(phi^2 + sigma^2 * periods)`, clamped to `RD_MAX`). A new player
    /// (`nb == 0`) is not inflated.
    pub fn inflated(&self, now_ms: u64) -> Self {
        if self.nb == 0 {
            return *self;
        }
        let periods = now_ms.saturating_sub(self.last_ms) as f64 / PERIOD_MS as f64;
        let phi = self.phi();
        let phi = (phi * phi + self.sigma * self.sigma * periods).sqrt();
        Self {
            rd: (phi * SCALE).clamp(RD_MIN, RD_MAX),
            ..*self
        }
    }
}

/// Result of one game for the player being rated.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Score {
    Loss,
    Draw,
    Win,
}

impl Score {
    /// 0, 0.5 or 1.
    pub fn value(self) -> f64 {
        match self {
            Score::Loss => 0.0,
            Score::Draw => 0.5,
            Score::Win => 1.0,
        }
    }

    /// The opponent's result.
    pub fn flip(self) -> Self {
        match self {
            Score::Loss => Score::Win,
            Score::Draw => Score::Draw,
            Score::Win => Score::Loss,
        }
    }
}

/// What the archive stores per player per game.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RatingChange {
    /// Display rating before the game.
    pub before: i16,
    /// RD before the game (after inflation for inactivity).
    pub rd_before: u16,
    /// Display rating after minus before.
    pub delta: i16,
}

/// A player's new stored rating plus the archive record.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Update {
    pub new: Rating,
    pub change: RatingChange,
}

/// Unclamped Glicko-2 state on the display scale, used by the multi-opponent function.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Glicko {
    pub rating: f64,
    pub rd: f64,
    pub sigma: f64,
}

/// One opponent and the result against them within a rating period.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Match {
    pub rating: f64,
    pub rd: f64,
    /// 1, 0.5 or 0 for the player being rated.
    pub score: f64,
}

fn g(phi: f64) -> f64 {
    1.0 / (1.0 + 3.0 * phi * phi / (std::f64::consts::PI * std::f64::consts::PI)).sqrt()
}

fn expected(mu: f64, mu_j: f64, phi_j: f64) -> f64 {
    1.0 / (1.0 + (-g(phi_j) * (mu - mu_j)).exp())
}

/// One Glicko-2 rating period against `matches`, exactly as published; no clamping.
/// With no matches only the RD grows (`phi' = sqrt(phi^2 + sigma^2)`).
pub fn rate_period(player: Glicko, matches: &[Match], tau: f64) -> Glicko {
    let mu = (player.rating - DEFAULT_RATING) / SCALE;
    let phi = player.rd / SCALE;
    if matches.is_empty() {
        let phi = (phi * phi + player.sigma * player.sigma).sqrt();
        return Glicko {
            rd: phi * SCALE,
            ..player
        };
    }
    let mut v_inv = 0.0;
    let mut delta_sum = 0.0;
    for m in matches {
        let mu_j = (m.rating - DEFAULT_RATING) / SCALE;
        let phi_j = m.rd / SCALE;
        let gj = g(phi_j);
        let e = expected(mu, mu_j, phi_j);
        v_inv += gj * gj * e * (1.0 - e);
        delta_sum += gj * (m.score - e);
    }
    let v = 1.0 / v_inv;
    let delta = v * delta_sum;

    let a = (player.sigma * player.sigma).ln();
    let phi2 = phi * phi;
    let f = |x: f64| {
        let ex = x.exp();
        ex * (delta * delta - phi2 - v - ex) / (2.0 * (phi2 + v + ex).powi(2))
            - (x - a) / (tau * tau)
    };
    let mut big_a = a;
    let mut big_b = if delta * delta > phi2 + v {
        (delta * delta - phi2 - v).ln()
    } else {
        let mut k = 1.0;
        while f(a - k * tau) < 0.0 && k < 1000.0 {
            k += 1.0;
        }
        a - k * tau
    };
    let mut f_a = f(big_a);
    let mut f_b = f(big_b);
    let mut iterations = 0;
    while (big_b - big_a).abs() > EPSILON && iterations < MAX_ITERATIONS {
        let c = big_a + (big_a - big_b) * f_a / (f_b - f_a);
        let f_c = f(c);
        if f_c * f_b <= 0.0 {
            big_a = big_b;
            f_a = f_b;
        } else {
            f_a /= 2.0;
        }
        big_b = c;
        f_b = f_c;
        iterations += 1;
    }
    let sigma = (big_a / 2.0).exp();
    let phi_star = (phi2 + sigma * sigma).sqrt();
    let phi_new = 1.0 / (1.0 / (phi_star * phi_star) + 1.0 / v).sqrt();
    let mu_new = mu + phi_new * phi_new * delta_sum;
    Glicko {
        rating: mu_new * SCALE + DEFAULT_RATING,
        rd: phi_new * SCALE,
        sigma,
    }
}

/// Rates `player` against one `opponent`, both taken as of before the game and inflated to
/// `now_ms`. Applies the RD clamp, volatility ceiling and the rating floor and ceiling.
/// Both inputs are validated ([`Rating::validate`]) and the result must be finite; otherwise
/// a [`RatingError`] is returned and the caller keeps the stored rows unchanged.
pub fn update(
    player: &Rating,
    opponent: &Rating,
    score: Score,
    now_ms: u64,
) -> Result<Update, RatingError> {
    player.validate()?;
    opponent.validate()?;
    let me = player.inflated(now_ms);
    let opp = opponent.inflated(now_ms);
    let out = rate_period(
        Glicko {
            rating: me.mu_display,
            rd: me.rd,
            sigma: me.sigma,
        },
        &[Match {
            rating: opp.mu_display,
            rd: opp.rd,
            score: score.value(),
        }],
        TAU,
    );
    for (name, value) in [("rating", out.rating), ("rd", out.rd), ("sigma", out.sigma)] {
        if !value.is_finite() {
            return Err(RatingError::NotFinite(name));
        }
    }
    let new = Rating {
        mu_display: out.rating.clamp(RATING_FLOOR, RATING_MAX),
        rd: out.rd.clamp(RD_MIN, RD_MAX),
        sigma: out.sigma.clamp(f64::MIN_POSITIVE, MAX_SIGMA),
        nb: player.nb.saturating_add(1),
        last_ms: now_ms,
    };
    let before = me.display();
    let delta = (i32::from(new.display()) - i32::from(before))
        .clamp(i32::from(i16::MIN), i32::from(i16::MAX)) as i16;
    Ok(Update {
        new,
        change: RatingChange {
            before,
            rd_before: me.rd_display(),
            delta,
        },
    })
}

/// Both updates of one game, each computed from the other's pre-game rating.
pub fn update_pair(
    white: &Rating,
    black: &Rating,
    white_score: Score,
    now_ms: u64,
) -> Result<(Update, Update), RatingError> {
    Ok((
        update(white, black, white_score, now_ms)?,
        update(black, white, white_score.flip(), now_ms)?,
    ))
}
