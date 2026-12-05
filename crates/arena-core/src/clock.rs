//! Pure, time-injected chess clock and lag tracker (centiseconds).
//!
//! Nothing here reads a clock: every call receives a monotonic `u64` in centiseconds (the
//! shard's `recv_at` of the socket frame, or the timer's `now`). The lag model is a port of
//! scalachess `LagTracker` / `Clock.step` (lichess-org/scalachess, `core/src/main/scala`,
//! `LagTracker.scala`, `Clock.scala`, `Stats.scala`), verified against the master source.
//!
//! Differences from `docs/ARCHITECTURE.md` section 5 (the source wins):
//! - `quotaGain` is **not** "20 at <= 15 s, 100 at >= 180 s, linear". The source is
//!   `min(100, estimated_total_seconds * 2 / 5 + 15)` with integer division, i.e. 15 at 0 s,
//!   21 at 15 s, 87 at 180 s and 100 from 213 s on. The quota still starts at 3x and is
//!   capped at 7x the gain.
//! - The tracked compensation is `min(lag, quota)`; the quota then becomes
//!   `min(quota + gain - comp, 7 * gain)`. The doc's `lag = min(claim, RTT, 100)` is not in
//!   scalachess (lila feeds it the client's claim); we apply it on top, as designed.
//! - The flag-timer grace is `max(compEstimate, min(quota, 50))` centiseconds: the tracker's
//!   `compEstimate` (`mean - 0.8 * deviation` of the decaying lag recorder, rounded,
//!   `0 <= x <= quota`) with a floor of half a second (never more than the quota), so a player
//!   with no lag history still gets a small fixed grace. scalachess `outOfTime(withGrace)`
//!   uses `min(quota, 200)`; lila's arbiter is therefore more lenient than ours. The timer
//!   is armed at [`Clock::flag_deadline_cs`] plus [`FLAG_DRAIN_SLACK_CS`].
//! - A zero initial time becomes `max(inc, 300 cs)` (scalachess `initTime`).
//! - Tuning-only statistics (`uncompStats`, `lagStats`, `compEst*` error fields) and berserk,
//!   `giveTime` and `frameLag` are not ported.
//! - Like scalachess `Clock.step`, a move is accepted only if its compensated move time is
//!   **below** the remaining time (`flagged = !active`): a move that is out of time is flagged
//!   even when it arrived within the grace of the flag timer; the grace only delays the
//!   *timer*, it never lets a late move stand. Remaining time is clamped to `0` (scalachess
//!   stores a negative value and reads it with `nonNeg`); once `0` is stored no move is ever
//!   accepted again.
//!
//! # Shard call order
//!
//! 1. Validate legality first (`game::unpack_move` on the position) **before** calling
//!    [`Clock::on_move`]. An illegal or malformed move must neither charge time nor change the
//!    lag quota, the ply count or the turn, and `on_move` cannot undo those.
//! 2. When a flag timer fires and a move with `recv_cs` stamped before the deadline is still
//!    pending, [`Clock::move_beats_flag`] decides which is processed first: the move is run
//!    through `on_move` (which may still flag it), otherwise the timer calls [`Clock::flag`].
//!    The timer is armed at the deadline plus [`FLAG_DRAIN_SLACK_CS`] so frames stamped before
//!    the deadline have reached the shard queue.

use shakmaty::Color;
use thiserror::Error;

/// Hard cap on the lag a single move may be compensated for, in centiseconds.
pub const MAX_LAG_CS: u32 = 100;

/// Minimum initial time when the control has `0` initial time (scalachess `initTime`).
const ZERO_LIMIT_MIN_CS: u32 = 300;

/// Floor of the flag grace in centiseconds (never above the quota).
const FLAG_GRACE_FLOOR_CS: u32 = 50;

/// The shard arms its flag timer at `flag_deadline_cs() + FLAG_DRAIN_SLACK_CS`, to be set from
/// the measured p99 delay between the socket stamp (`recv_at`) and the shard enqueue; default
/// 5 centiseconds.
pub const FLAG_DRAIN_SLACK_CS: u64 = 5;

/// Upper bound of the quota gain (scalachess `maxQuotaGainFor`).
const QUOTA_GAIN_CAP_CS: u64 = 100;

/// Decaying recorder constants (scalachess `DecayingStats.empty`).
const DECAY: f32 = 0.85;
const INITIAL_DEVIATION: f32 = 4.0;
const DEVIATION_WEIGHT: f32 = 0.8;

fn idx(color: Color) -> usize {
    match color {
        Color::White => 0,
        Color::Black => 1,
    }
}

fn to_i64(value: u64) -> i64 {
    i64::try_from(value).unwrap_or(i64::MAX)
}

fn clamp_i32(value: i64) -> i32 {
    i32::try_from(value.clamp(0, i64::from(i32::MAX))).unwrap_or(i32::MAX)
}

/// Time control in centiseconds.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ClockConfig {
    pub initial_cs: u32,
    pub inc_cs: u32,
}

impl ClockConfig {
    pub fn new(initial_cs: u32, inc_cs: u32) -> Self {
        Self { initial_cs, inc_cs }
    }

    /// `initial + 40 * increment`, in whole seconds (scalachess `estimateTotalSeconds`).
    pub fn estimated_duration_secs(&self) -> u64 {
        (u64::from(self.initial_cs) + 40 * u64::from(self.inc_cs)) / 100
    }

    /// Time each side starts with.
    pub fn start_cs(&self) -> i32 {
        let cs = if self.initial_cs == 0 {
            self.inc_cs.max(ZERO_LIMIT_MIN_CS)
        } else {
            self.initial_cs
        };
        clamp_i32(i64::from(cs))
    }

    /// Lag quota refill per move (scalachess `maxQuotaGainFor`).
    pub fn quota_gain_cs(&self) -> u32 {
        let gain =
            (self.estimated_duration_secs().saturating_mul(2) / 5 + 15).min(QUOTA_GAIN_CAP_CS);
        u32::try_from(gain).unwrap_or(100)
    }
}

/// Port of scalachess `LagTracker` (compensation quota plus decaying lag estimate).
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct LagTracker {
    quota_gain: u32,
    quota: u32,
    quota_max: u32,
    /// `(mean, deviation)` of the decaying recorder; `None` before the first sample.
    estimator: Option<(f32, f32)>,
    comp_estimate: Option<u32>,
}

impl LagTracker {
    pub fn new(config: &ClockConfig) -> Self {
        let gain = config.quota_gain_cs();
        Self {
            quota_gain: gain,
            quota: gain * 3,
            quota_max: gain * 7,
            estimator: None,
            comp_estimate: None,
        }
    }

    pub fn quota_gain_cs(&self) -> u32 {
        self.quota_gain
    }

    /// Lag still compensable right now.
    pub fn quota_cs(&self) -> u32 {
        self.quota
    }

    pub fn quota_max_cs(&self) -> u32 {
        self.quota_max
    }

    /// Lowball estimate of the next move's compensation, `0` before any sample.
    pub fn comp_estimate_cs(&self) -> u32 {
        self.comp_estimate.unwrap_or(0).min(self.quota)
    }

    /// Grace the flag timer adds to the remaining time: `max(comp_estimate, min(quota, 50))`.
    pub fn flag_grace_cs(&self) -> u32 {
        self.comp_estimate_cs()
            .max(self.quota.min(FLAG_GRACE_FLOOR_CS))
    }

    /// A timed move: returns the compensation granted (`min(lag, quota)`) and updates the
    /// quota (`min(quota + gain - comp, quota_max)`) and the estimate.
    pub fn on_move(&mut self, lag_cs: u32) -> u32 {
        let comp = lag_cs.min(self.quota);
        self.quota = self
            .quota
            .saturating_add(self.quota_gain)
            .saturating_sub(comp)
            .min(self.quota_max);
        self.record_lag(lag_cs);
        comp
    }

    /// Feeds the estimator without touching the quota (moves before the clock runs).
    pub fn record_lag(&mut self, lag_cs: u32) {
        let value = lag_cs.min(self.quota_max) as f32;
        let (mean, deviation) = match self.estimator {
            None => (value, INITIAL_DEVIATION),
            Some((mean, deviation)) => {
                let delta = mean - value;
                (
                    value + DECAY * delta,
                    DECAY * deviation + (1.0 - DECAY) * delta.abs(),
                )
            }
        };
        self.estimator = Some((mean, deviation));
        let estimate = (mean - DEVIATION_WEIGHT * deviation + 0.5).floor().max(0.0) as u32;
        self.comp_estimate = Some(estimate.min(self.quota));
    }
}

/// Why a clock operation was refused.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Error)]
pub enum ClockError {
    #[error("it is not that side's turn")]
    WrongTurn,
    #[error("the clock is paused")]
    Paused,
    #[error("the clock is stopped")]
    Stopped,
}

/// Result of [`Clock::on_move`].
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct MoveOutcome {
    /// Mover's remaining time after the move (increment included), never negative.
    pub remaining_after: i32,
    /// Lag compensation granted for this move, `<= quota` and `<= MAX_LAG_CS`.
    pub compensated_cs: u32,
    /// The mover was out of time; the clock is stopped and the flagged side stays on turn.
    pub flagged: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Phase {
    /// Before black's first move; neither side's time runs.
    NotStarted,
    Running {
        since_cs: u64,
    },
    /// Restart rule or an explicit [`Clock::pause`]; time is frozen.
    Paused,
    /// Game over; time is frozen for good.
    Stopped,
}

/// Two-sided clock; the side `turn` is the one on move.
#[derive(Clone, Debug, PartialEq)]
pub struct Clock {
    config: ClockConfig,
    remaining: [i32; 2],
    turn: Color,
    phase: Phase,
    plies: u32,
    lag: [LagTracker; 2],
}

impl Clock {
    /// Fresh clock, white to move, not running.
    pub fn new(config: ClockConfig) -> Self {
        let start = config.start_cs();
        Self {
            config,
            remaining: [start; 2],
            turn: Color::White,
            phase: Phase::NotStarted,
            plies: 0,
            lag: [LagTracker::new(&config), LagTracker::new(&config)],
        }
    }

    /// Restart rule: the clock as it was after the last journaled move (`remaining` per colour
    /// indexed White, Black; `turn` the side on move; `plies` moves played). Lag trackers start
    /// fresh. With at least two plies it comes back paused; call [`Clock::resume`] when play
    /// continues. Negative values are clamped to `0`.
    pub fn restore(config: ClockConfig, remaining: [i32; 2], turn: Color, plies: u32) -> Self {
        Self {
            config,
            remaining: [remaining[0].max(0), remaining[1].max(0)],
            turn,
            phase: if plies >= 2 {
                Phase::Paused
            } else {
                Phase::NotStarted
            },
            plies,
            lag: [LagTracker::new(&config), LagTracker::new(&config)],
        }
    }

    pub fn config(&self) -> &ClockConfig {
        &self.config
    }

    pub fn turn(&self) -> Color {
        self.turn
    }

    /// Side whose time is currently running.
    pub fn running(&self) -> Option<Color> {
        matches!(self.phase, Phase::Running { .. }).then_some(self.turn)
    }

    /// Instant the running side's time started, `None` when not running.
    pub fn since_cs(&self) -> Option<u64> {
        match self.phase {
            Phase::Running { since_cs } => Some(since_cs),
            _ => None,
        }
    }

    pub fn lag(&self, color: Color) -> &LagTracker {
        &self.lag[idx(color)]
    }

    /// Stored remaining time (as of the last move, pause or stop).
    pub fn remaining(&self, color: Color) -> i32 {
        self.remaining[idx(color)]
    }

    /// Remaining time at `now_cs`: the running side's pending time is deducted, floored at `0`.
    pub fn remaining_at(&self, color: Color, now_cs: u64) -> i32 {
        let stored = i64::from(self.remaining[idx(color)]);
        match self.phase {
            Phase::Running { since_cs } if color == self.turn => {
                clamp_i32(stored.saturating_sub(to_i64(now_cs.saturating_sub(since_cs))))
            }
            _ => clamp_i32(stored),
        }
    }

    /// Instant after which the running side is out of time: `since + remaining + grace` with
    /// grace [`LagTracker::flag_grace_cs`]. A shard arms its flag timer at this value plus
    /// [`FLAG_DRAIN_SLACK_CS`]; [`Clock::move_beats_flag`] orders a pending move against it.
    pub fn flag_deadline_cs(&self) -> Option<u64> {
        let Phase::Running { since_cs } = self.phase else {
            return None;
        };
        let remaining = u64::try_from(self.remaining[idx(self.turn)]).unwrap_or(0);
        let grace = u64::from(self.lag[idx(self.turn)].flag_grace_cs());
        Some(since_cs.saturating_add(remaining).saturating_add(grace))
    }

    /// The running side is past its deadline at `now_cs` (strictly: at the deadline a move
    /// still wins).
    pub fn is_flagged(&self, now_cs: u64) -> bool {
        self.flag_deadline_cs()
            .is_some_and(|deadline| now_cs > deadline)
    }

    /// Ordering rule for the shard: is a move stamped `recv_cs` to be processed before a firing
    /// flag timer? `true` when the clock is not running or `recv_cs <= flag_deadline_cs()`. It
    /// only chooses the order; [`Clock::on_move`] still flags a move that is out of time.
    pub fn move_beats_flag(&self, recv_cs: u64) -> bool {
        self.flag_deadline_cs()
            .is_none_or(|deadline| recv_cs <= deadline)
    }

    /// The flag timer fired at `now_cs`: when the running side is out of time, stops the clock,
    /// zeroes that side and returns its colour. Otherwise a no-op returning `None`.
    pub fn flag(&mut self, now_cs: u64) -> Option<Color> {
        if !self.is_flagged(now_cs) {
            return None;
        }
        self.remaining[idx(self.turn)] = 0;
        self.phase = Phase::Stopped;
        Some(self.turn)
    }

    /// Starts the clock explicitly (`on_move` already does it after black's first move).
    /// No-op unless not yet started.
    pub fn start(&mut self, now_cs: u64) {
        if self.phase == Phase::NotStarted {
            self.phase = Phase::Running { since_cs: now_cs };
        }
    }

    /// A move by `color` received at `recv_cs`. `lag_claim_cs` is the client's claim (`None`: no
    /// compensation), `server_rtt_cs` the measured round trip (`None`: unknown, no cap); the lag
    /// used is `min(claim, rtt, MAX_LAG_CS)`.
    ///
    /// Before the clock runs only the lag estimator learns; black's first move starts it.
    /// While running: `move_time = max(0, elapsed - comp)`, the mover pays `move_time` and
    /// gains the increment if `move_time < remaining`. Otherwise the mover is out of time
    /// (scalachess `Clock.step`: `flagged = !active`): the clock stops, `0` is stored, no
    /// increment is added and `flagged` is set, wherever `recv_cs` lies relative to the timer.
    /// Validate move legality before calling (module docs, "Shard call order").
    pub fn on_move(
        &mut self,
        color: Color,
        recv_cs: u64,
        lag_claim_cs: Option<u32>,
        server_rtt_cs: Option<u32>,
    ) -> Result<MoveOutcome, ClockError> {
        match self.phase {
            Phase::Stopped => return Err(ClockError::Stopped),
            Phase::Paused => return Err(ClockError::Paused),
            Phase::NotStarted | Phase::Running { .. } => {}
        }
        if color != self.turn {
            return Err(ClockError::WrongTurn);
        }
        let i = idx(color);
        let lag = lag_claim_cs
            .unwrap_or(0)
            .min(server_rtt_cs.unwrap_or(u32::MAX))
            .min(MAX_LAG_CS);
        self.plies = self.plies.saturating_add(1);
        let next = !color;

        let Phase::Running { since_cs } = self.phase else {
            if lag_claim_cs.is_some() {
                self.lag[i].record_lag(lag);
            }
            self.turn = next;
            if self.plies >= 2 {
                self.phase = Phase::Running { since_cs: recv_cs };
            }
            return Ok(MoveOutcome {
                remaining_after: self.remaining[i],
                compensated_cs: 0,
                flagged: false,
            });
        };

        let elapsed = recv_cs.saturating_sub(since_cs);
        let comp = self.lag[i].on_move(lag);
        let move_time = elapsed.saturating_sub(u64::from(comp));
        let stored = self.remaining[i];
        let active = move_time < u64::try_from(stored).unwrap_or(0);
        let inc = if active {
            i64::from(self.config.inc_cs)
        } else {
            0
        };
        let after = clamp_i32(
            i64::from(stored)
                .saturating_sub(to_i64(move_time))
                .saturating_add(inc),
        );
        self.remaining[i] = after;
        let flagged = !active;
        if flagged {
            self.phase = Phase::Stopped;
        } else {
            self.turn = next;
            self.phase = Phase::Running { since_cs: recv_cs };
        }
        Ok(MoveOutcome {
            remaining_after: after,
            compensated_cs: comp,
            flagged,
        })
    }

    /// Freezes time at `now_cs` (deducting the running side's pending time) without ending the
    /// game; [`Clock::resume`] continues. No-op unless running.
    pub fn pause(&mut self, now_cs: u64) {
        if let Phase::Running { since_cs } = self.phase {
            let i = idx(self.turn);
            let pending = to_i64(now_cs.saturating_sub(since_cs));
            self.remaining[i] = clamp_i32(i64::from(self.remaining[i]).saturating_sub(pending));
            self.phase = Phase::Paused;
        }
    }

    /// Continues a paused clock: the side on move starts spending at `now_cs`.
    pub fn resume(&mut self, now_cs: u64) {
        if self.phase == Phase::Paused {
            self.phase = Phase::Running { since_cs: now_cs };
        }
    }

    /// Game over at `now_cs` (resign, mate, draw): settles the running side and stops for good.
    pub fn stop(&mut self, now_cs: u64) {
        self.pause(now_cs);
        self.phase = Phase::Stopped;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use proptest::prelude::*;

    const W: Color = Color::White;
    const B: Color = Color::Black;

    fn cfg(initial_s: u32, inc_s: u32) -> ClockConfig {
        ClockConfig::new(initial_s * 100, inc_s * 100)
    }

    /// Plays one move each so the clock runs from `t = 1000` with white to move.
    fn running(config: ClockConfig) -> Clock {
        let mut c = Clock::new(config);
        c.on_move(W, 900, None, None).unwrap();
        c.on_move(B, 1000, None, None).unwrap();
        assert_eq!(c.running(), Some(W));
        assert_eq!(c.since_cs(), Some(1000));
        c
    }

    #[test]
    fn quota_gain_follows_source_formula() {
        assert_eq!(cfg(0, 0).quota_gain_cs(), 15);
        assert_eq!(cfg(15, 0).quota_gain_cs(), 21);
        assert_eq!(cfg(60, 0).quota_gain_cs(), 39);
        assert_eq!(cfg(180, 0).quota_gain_cs(), 87);
        assert_eq!(cfg(180, 2).quota_gain_cs(), 100);
        assert_eq!(cfg(600, 5).quota_gain_cs(), 100);
        let t = LagTracker::new(&cfg(60, 0));
        assert_eq!(t.quota_cs(), 117);
        assert_eq!(t.quota_max_cs(), 273);
    }

    #[test]
    fn estimated_duration_and_zero_limit() {
        assert_eq!(cfg(180, 2).estimated_duration_secs(), 260);
        assert_eq!(ClockConfig::new(0, 100).start_cs(), 300);
        assert_eq!(ClockConfig::new(0, 500).start_cs(), 500);
        assert_eq!(cfg(60, 0).start_cs(), 6000);
    }

    #[test]
    fn clock_does_not_run_before_black_moves() {
        let mut c = Clock::new(cfg(60, 1));
        assert_eq!(c.running(), None);
        assert_eq!(c.flag_deadline_cs(), None);
        assert_eq!(c.remaining_at(W, 99_999), 6000);
        let out = c.on_move(W, 500, Some(30), Some(30)).unwrap();
        assert_eq!(
            out,
            MoveOutcome {
                remaining_after: 6000,
                compensated_cs: 0,
                flagged: false
            }
        );
        assert_eq!(c.running(), None);
        assert_eq!(c.lag(W).quota_cs(), 3 * c.lag(W).quota_gain_cs());
        assert_eq!(c.lag(W).comp_estimate_cs(), 27);
        c.on_move(B, 1000, None, None).unwrap();
        assert_eq!(c.running(), Some(W));
        assert_eq!(c.remaining_at(W, 1300), 5700);
        assert_eq!(c.remaining_at(B, 1300), 6000);
    }

    #[test]
    fn increment_is_added_and_time_is_charged() {
        let mut c = running(cfg(60, 2));
        let out = c.on_move(W, 1300, None, None).unwrap();
        assert_eq!(out.remaining_after, 6000 - 300 + 200);
        assert_eq!(out.compensated_cs, 0);
        assert!(!out.flagged);
        assert_eq!(c.running(), Some(B));
        assert_eq!(c.since_cs(), Some(1300));
        assert_eq!(c.remaining_at(B, 1400), 5900);
    }

    #[test]
    fn compensation_is_capped_by_quota_and_hard_cap() {
        let mut c = running(cfg(60, 0));
        assert_eq!(c.lag(W).quota_cs(), 117);
        // claim 500 is capped to 100 by MAX_LAG_CS, then by RTT 60.
        let out = c.on_move(W, 1200, Some(500), Some(60)).unwrap();
        assert_eq!(out.compensated_cs, 60);
        assert_eq!(out.remaining_after, 6000 - (200 - 60));
        let out = c.on_move(B, 1300, Some(500), None).unwrap();
        assert_eq!(out.compensated_cs, 100);
        // Black quota 117 -> 117 + 39 - 100 = 56; the next big claim is capped by the quota.
        assert_eq!(c.lag(B).quota_cs(), 56);
        c.on_move(W, 1400, None, None).unwrap();
        let out = c.on_move(B, 1500, Some(100), None).unwrap();
        assert_eq!(out.compensated_cs, 56);
    }

    #[test]
    fn quota_regenerates_and_is_capped() {
        let mut c = running(cfg(60, 0));
        let gain = c.lag(W).quota_gain_cs();
        let max = c.lag(W).quota_max_cs();
        let mut t = 1000;
        for _ in 0..50 {
            t += 100;
            c.on_move(W, t, None, None).unwrap();
            t += 100;
            c.on_move(B, t, None, None).unwrap();
        }
        assert_eq!(c.lag(W).quota_cs(), max);
        t += 100;
        let out = c.on_move(W, t, Some(100), None).unwrap();
        assert_eq!(out.compensated_cs, 100);
        assert_eq!(c.lag(W).quota_cs(), max - 100 + gain);
        t += 100;
        c.on_move(B, t, None, None).unwrap();
        t += 100;
        c.on_move(W, t, None, None).unwrap();
        assert_eq!(c.lag(W).quota_cs(), max - 100 + 2 * gain);
    }

    #[test]
    fn comp_estimate_follows_decaying_recorder() {
        let mut t = LagTracker::new(&cfg(60, 0));
        assert_eq!(t.comp_estimate_cs(), 0);
        t.record_lag(50);
        // mean 50, deviation 4: 50 - 3.2 = 46.8 -> 47
        assert_eq!(t.comp_estimate_cs(), 47);
        t.record_lag(50);
        // mean 50, deviation 3.4: 50 - 2.72 = 47.28 -> 47
        assert_eq!(t.comp_estimate_cs(), 47);
        t.record_lag(0);
        // mean 0.85 * 50 = 42.5, deviation 0.85 * 3.4 + 0.15 * 50 = 10.39: 34.19 -> 34
        assert_eq!(t.comp_estimate_cs(), 34);
    }

    #[test]
    fn flag_deadline_includes_grace() {
        let mut c = running(cfg(10, 0));
        // no lag history: grace is the floor min(quota 57, 50)
        assert_eq!(c.flag_deadline_cs(), Some(2050));
        c.on_move(W, 1100, Some(40), Some(40)).unwrap();
        c.on_move(B, 1200, Some(40), Some(40)).unwrap();
        let est = c.lag(W).comp_estimate_cs();
        assert!(est > 0 && est < 50);
        // two moves with claim 40 spent quota: 57 + 19 - 40 = 36 after the first, 36 + 19 - 36
        let quota = c.lag(W).quota_cs();
        let grace = u64::from(c.lag(W).flag_grace_cs());
        assert_eq!(grace, u64::from(est.max(quota.min(50))));
        assert!(grace >= u64::from(est));
        let remaining = u64::try_from(c.remaining(W)).unwrap();
        let deadline = c.flag_deadline_cs().unwrap();
        assert_eq!(deadline, 1200 + remaining + grace);
        assert!(!c.is_flagged(deadline));
        assert!(c.is_flagged(deadline + 1));
        assert_eq!(c.flag(deadline), None);
        assert_eq!(c.flag(deadline + 1), Some(W));
        assert_eq!(c.remaining(W), 0);
        assert_eq!(c.running(), None);
        assert_eq!(
            c.on_move(W, deadline + 2, None, None),
            Err(ClockError::Stopped)
        );
    }

    #[test]
    fn flag_grace_is_the_larger_of_estimate_and_floor_capped_by_quota() {
        assert_eq!(FLAG_DRAIN_SLACK_CS, 5);
        let mut t = LagTracker::new(&cfg(60, 0));
        assert_eq!(t.flag_grace_cs(), 50);
        t.record_lag(100);
        // mean 100, deviation 4: 96.8 -> 97, below the quota 117
        assert_eq!(t.comp_estimate_cs(), 97);
        assert_eq!(t.flag_grace_cs(), 97);
        // a tiny quota caps the floor: 0 s control, gain 15, quota 45
        let tiny = LagTracker::new(&cfg(0, 0));
        assert_eq!(tiny.quota_cs(), 45);
        assert_eq!(tiny.flag_grace_cs(), 45);
        let mut c = running(ClockConfig::new(0, 0));
        assert_eq!(c.remaining(W), 300);
        assert_eq!(c.flag_deadline_cs(), Some(1000 + 300 + 45));
        assert!(!c.is_flagged(1345));
        assert_eq!(c.flag(1346), Some(W));
    }

    #[test]
    fn move_stamped_before_the_deadline_orders_first_but_out_of_time_is_flagged() {
        let mut c = running(cfg(10, 1));
        let deadline = c.flag_deadline_cs().unwrap();
        assert_eq!(deadline, 2050);
        assert!(c.move_beats_flag(deadline));
        assert!(!c.move_beats_flag(deadline + 1));
        // 1 cs before time runs out: accepted, increment added
        let mut ok = c.clone();
        let out = ok.on_move(W, 1999, None, None).unwrap();
        assert!(!out.flagged);
        assert_eq!(out.remaining_after, 1 + 100);
        // elapsed == remaining is out of time (move time not below remaining)
        let mut at_zero = c.clone();
        let out = at_zero.on_move(W, 2000, None, None).unwrap();
        assert!(out.flagged);
        assert_eq!(out.remaining_after, 0);
        assert_eq!(at_zero.running(), None);
        assert_eq!(at_zero.turn(), W);
        let out = c.on_move(W, deadline + 1, None, None).unwrap();
        assert!(out.flagged);
        assert_eq!(c.remaining(W), 0);
    }

    #[test]
    fn move_in_the_grace_window_without_compensation_is_flagged() {
        // remaining 30, lag estimate ~52, no claim: arrival at elapsed 60 is inside the timer's
        // deadline (1000 + 30 + 52) but the move time 60 is not below 30
        let mut c = Clock::restore(cfg(60, 0), [30, 6000], W, 2);
        c.resume(1000);
        c.lag[idx(W)].record_lag(55);
        assert!(c.lag(W).comp_estimate_cs() >= 50);
        assert!(c.move_beats_flag(1060));
        let out = c.on_move(W, 1060, None, None).unwrap();
        assert!(out.flagged);
        assert_eq!(out.remaining_after, 0);
        assert_eq!(c.remaining(W), 0);
        assert_eq!(c.running(), None);
        assert_eq!(c.on_move(W, 1061, None, None), Err(ClockError::Stopped));
    }

    #[test]
    fn late_move_with_enough_compensation_is_not_flagged() {
        let mut c = running(cfg(10, 0));
        // 10 s control: gain 19, quota 57; elapsed 1050 - 57 = 993 < 1000.
        let out = c.on_move(W, 2050, Some(100), None).unwrap();
        assert_eq!(out.compensated_cs, 57);
        assert!(!out.flagged);
        assert_eq!(out.remaining_after, 7);
    }

    #[test]
    fn wrong_turn_and_paused_are_refused() {
        let mut c = running(cfg(60, 0));
        assert_eq!(c.on_move(B, 1100, None, None), Err(ClockError::WrongTurn));
        c.pause(1100);
        assert_eq!(c.on_move(W, 1200, None, None), Err(ClockError::Paused));
    }

    #[test]
    fn pause_resume_and_stop_settle_pending_time() {
        let mut c = running(cfg(60, 0));
        c.pause(1250);
        assert_eq!(c.remaining(W), 5750);
        assert_eq!(c.flag_deadline_cs(), None);
        assert_eq!(c.remaining_at(W, 9999), 5750);
        c.resume(5000);
        assert_eq!(c.remaining_at(W, 5100), 5650);
        c.stop(5200);
        assert_eq!(c.remaining(W), 5550);
        c.resume(6000);
        assert_eq!(c.running(), None);
    }

    #[test]
    fn restore_returns_to_value_after_last_journaled_move() {
        let config = cfg(60, 2);
        let mut c = Clock::restore(config, [5000, 5800], W, 12);
        assert_eq!(c.running(), None);
        assert_eq!(c.remaining_at(W, 1_000_000), 5000);
        assert_eq!(c.flag_deadline_cs(), None);
        c.resume(40_000);
        assert_eq!(c.running(), Some(W));
        assert_eq!(c.remaining_at(W, 40_100), 4900);
        assert_eq!(c.lag(W).quota_cs(), 3 * c.lag(W).quota_gain_cs());
        let out = c.on_move(W, 40_300, None, None).unwrap();
        assert_eq!(out.remaining_after, 5000 - 300 + 200);

        let early = Clock::restore(config, [6000, 6000], B, 1);
        assert_eq!(early.running(), None);
        let clamped = Clock::restore(config, [-5, 10], W, 2);
        assert_eq!(clamped.remaining(W), 0);
    }

    #[test]
    fn extreme_inputs_do_not_panic() {
        let config = ClockConfig::new(u32::MAX, u32::MAX);
        let mut c = Clock::new(config);
        c.on_move(W, u64::MAX, Some(u32::MAX), Some(u32::MAX))
            .unwrap();
        c.on_move(B, u64::MAX, Some(u32::MAX), Some(u32::MAX))
            .unwrap();
        c.on_move(W, 0, Some(u32::MAX), None).unwrap();
        let _ = c.flag_deadline_cs();
        let _ = c.remaining_at(W, u64::MAX);
        c.pause(0);
        c.resume(u64::MAX);
        let _ = c.is_flagged(u64::MAX);
        let _ = c.on_move(B, u64::MAX, None, None);
        assert!(c.remaining(W) >= 0 && c.remaining(B) >= 0);
    }

    fn arb_config() -> impl Strategy<Value = ClockConfig> {
        (0u32..=2_000_000, 0u32..=60_000).prop_map(|(i, n)| ClockConfig::new(i, n))
    }

    #[derive(Clone, Debug)]
    struct Step {
        dt: u64,
        claim: Option<u32>,
        rtt: Option<u32>,
    }

    fn arb_steps() -> impl Strategy<Value = Vec<Step>> {
        prop::collection::vec(
            (
                0u64..=20_000,
                prop::option::of(0u32..=5_000),
                prop::option::of(0u32..=5_000),
            )
                .prop_map(|(dt, claim, rtt)| Step { dt, claim, rtt }),
            0..80,
        )
    }

    proptest! {
        #[test]
        fn compensation_and_quota_stay_bounded(config in arb_config(), steps in arb_steps()) {
            let mut c = Clock::new(config);
            let mut now = 0u64;
            for s in steps {
                now += s.dt;
                let mover = c.turn();
                let quota_before = c.lag(mover).quota_cs();
                match c.on_move(mover, now, s.claim, s.rtt) {
                    Ok(out) => {
                        prop_assert!(out.compensated_cs <= quota_before);
                        prop_assert!(out.compensated_cs <= MAX_LAG_CS);
                        prop_assert!(out.remaining_after >= 0);
                    }
                    Err(_) => break,
                }
                for side in [W, B] {
                    let l = c.lag(side);
                    prop_assert!(l.quota_cs() <= l.quota_max_cs());
                    prop_assert!(l.comp_estimate_cs() <= l.quota_cs());
                    prop_assert!(c.remaining(side) >= 0);
                }
            }
        }

        #[test]
        fn monotonic_time_never_panics_and_never_goes_negative(
            config in arb_config(),
            steps in arb_steps(),
            probe in 0u64..=u64::MAX / 4,
        ) {
            let mut c = Clock::new(config);
            let mut now = 0u64;
            for s in steps {
                now += s.dt;
                if c.flag(now).is_some() {
                    break;
                }
                let mover = c.turn();
                if c.on_move(mover, now, s.claim, s.rtt).is_err() {
                    break;
                }
                prop_assert!(c.remaining_at(W, now + probe) >= 0);
                prop_assert!(c.remaining_at(B, now + probe) >= 0);
            }
        }

        #[test]
        fn move_stamped_within_deadline_orders_before_the_timer(
            config in arb_config(),
            steps in arb_steps(),
            slack in 0u64..=500,
        ) {
            let mut c = Clock::new(config);
            let mut now = 0u64;
            for s in steps {
                now += s.dt;
                let mover = c.turn();
                if let Some(deadline) = c.flag_deadline_cs() {
                    let recv = now.min(deadline.saturating_sub(slack.min(deadline)));
                    prop_assert!(c.move_beats_flag(recv));
                    prop_assert!(!c.is_flagged(recv));
                    let mut probe = c.clone();
                    let out = probe.on_move(mover, recv, s.claim, s.rtt).unwrap();
                    if out.flagged {
                        prop_assert_eq!(probe.remaining(mover), 0);
                        prop_assert_eq!(probe.running(), None);
                    }
                    prop_assert!(!c.move_beats_flag(deadline + 1));
                    now = recv;
                }
                if c.on_move(mover, now, s.claim, s.rtt).is_err() {
                    break;
                }
            }
        }

        #[test]
        fn once_zero_is_stored_no_move_is_accepted(
            config in arb_config(),
            steps in arb_steps(),
        ) {
            let mut c = Clock::new(config);
            let mut now = 0u64;
            for s in steps {
                now += s.dt;
                if c.flag(now).is_some() {
                    prop_assert_eq!(c.remaining(c.turn()), 0);
                    for later in [now, now + 1, now + 100_000] {
                        prop_assert_eq!(
                            c.clone().on_move(c.turn(), later, s.claim, s.rtt),
                            Err(ClockError::Stopped)
                        );
                    }
                    break;
                }
                let mover = c.turn();
                let was_running = c.running().is_some();
                let stored = c.remaining(mover);
                match c.on_move(mover, now, s.claim, s.rtt) {
                    Ok(out) => {
                        if was_running && stored == 0 {
                            prop_assert!(out.flagged);
                        }
                        if out.flagged {
                            prop_assert_eq!(c.remaining(mover), 0);
                            prop_assert_eq!(
                                c.on_move(mover, now + 1, None, None),
                                Err(ClockError::Stopped)
                            );
                            break;
                        }
                    }
                    Err(_) => break,
                }
            }
        }

        #[test]
        fn a_stored_zero_flags_every_move_even_with_steady_lag_and_premoves(
            config in arb_config(),
            start in 0u64..=1_000_000,
            dt in 0u64..=500,
            claim in prop::option::of(0u32..=100),
            rtt in prop::option::of(0u32..=100),
        ) {
            let mut c = Clock::restore(config, [0, 0], W, 2);
            c.resume(start);
            // dt == 0 is a premove: elapsed time zero, still not below the remaining 0
            let out = c.on_move(W, start + dt, claim, rtt).unwrap();
            prop_assert!(out.flagged);
            prop_assert_eq!(out.remaining_after, 0);
            prop_assert_eq!(c.running(), None);
        }

        #[test]
        fn restore_then_resume_matches_the_stored_clock(
            config in arb_config(),
            w in 0i32..=i32::MAX,
            b in 0i32..=i32::MAX,
            plies in 2u32..200,
            at in 0u64..=u64::MAX / 2,
        ) {
            let turn = if plies % 2 == 0 { W } else { B };
            let mut c = Clock::restore(config, [w, b], turn, plies);
            prop_assert_eq!(c.remaining_at(W, at), w);
            prop_assert_eq!(c.remaining_at(B, at), b);
            c.resume(at);
            prop_assert_eq!(c.remaining_at(turn, at), if turn == W { w } else { b });
        }
    }
}
