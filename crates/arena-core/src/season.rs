//! The season ladder (D-56): a Glicko-2 rating replayed from 1500 over the games that count,
//! folded in archive commit order (`feed_seq`), and the standings derived from it.
//!
//! Pure and deterministic: the same rows in the same order give the same state, whether they
//! are folded at boot from the season's first game or tailed live page by page, and a row
//! delivered twice is ignored by its sequence number. Every counted game is its own rating
//! period, exactly as in the archive ([`update_pair`] at the game's `end_ms`), but every player
//! starts the season at [`Rating::initial`] and creation hints are not used, so nothing outside
//! the season's own games can move a season rating.
//!
//! Memory per player is bounded: the distinct-opponent set stops growing at `min_opponents`,
//! and per-pair game counts are kept only for the newest two local days.
//!
//! Contest rules (D-62): weekly session windows of local time ([`Session`]), one exact clock
//! ([`Control`]), disqualified players ([`SeasonRules::exclude`]) and void windows
//! ([`VoidWindow`]). The last two may be amended after the start; the caller then folds the
//! season again from scratch with the amended rules ([`SeasonRules::frozen_changes`]).

use std::{
    cmp::Ordering,
    collections::{BTreeSet, HashMap},
    fmt,
};

use thiserror::Error;

use crate::{
    codec::{FLAG_CHALLENGE, FLAG_REMATCH, Outcome},
    glicko2::{Rating, Score, update_pair},
};

/// One day in milliseconds.
pub const DAY_MS: u64 = 86_400_000;
/// One week in milliseconds.
pub const WEEK_MS: u64 = 7 * DAY_MS;
/// Minutes in a day.
const DAY_MIN: u32 = 1_440;
/// Minutes in a week.
const WEEK_MIN: u32 = 7 * DAY_MIN;
/// Days from a Monday to 1970-01-01, a Thursday.
const EPOCH_WEEKDAY: u64 = 3;
/// Day names of a [`Session`], Monday first.
const DAYS: [&str; 7] = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"];
/// Longest initial time of a [`Control`], in minutes.
const MAX_CONTROL_MIN: u32 = 180;
/// Longest increment of a [`Control`], in seconds.
const MAX_CONTROL_INC_S: u32 = 180;

/// A contest rule that cannot be read.
#[derive(Debug, Clone, PartialEq, Eq, Error)]
pub enum RuleError {
    #[error(
        "session `{0}`: expected `day HH:MM-HH:MM` with day mon, tue, wed, thu, fri, sat or sun, \
         hours 00..=23 and minutes 00..=59 (an end not after the start is on the next day)"
    )]
    Session(String),
    #[error("session `{0}` is empty: its start and end are the same time")]
    EmptySession(String),
    #[error("sessions `{0}` and `{1}` overlap")]
    Overlap(String, String),
    #[error(
        "time control `{0}`: expected `minutes+seconds` such as `5+3`, minutes 0..=180, \
         seconds 0..=180, plain decimal numbers"
    )]
    Control(String),
}

/// A weekly window of local time (`day_offset_ms` from UTC, no daylight saving) in which a
/// counted game must start: `"sat 20:00-22:30"`. The start is inclusive, the end exclusive. An
/// end at or before the start is on the next day (`"sat 23:00-01:00"` runs into Sunday,
/// `"sun 22:00-00:00"` ends at Monday midnight), so a window is 1 minute to 23 h 59 min long.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Session {
    /// Minutes from local Monday 00:00 to the start.
    start_min: u32,
    /// Length in minutes, `1..DAY_MIN`.
    len_min: u32,
}

/// `HH:MM` with two digits each, hours `00..=23`, minutes `00..=59`: minutes since midnight.
fn clock_minutes(text: &str) -> Option<u32> {
    let (hours, minutes) = text.split_once(':')?;
    let two = |part: &str| {
        (part.len() == 2 && part.bytes().all(|b| b.is_ascii_digit()))
            .then(|| part.parse::<u32>().ok())
            .flatten()
    };
    let (h, m) = (two(hours)?, two(minutes)?);
    (h < 24 && m < 60).then_some(h * 60 + m)
}

/// The milliseconds since local Monday 00:00 of a UTC time.
fn week_ms(utc_ms: u64, day_offset_ms: i64) -> u64 {
    let local = i128::from(utc_ms) + i128::from(day_offset_ms) + i128::from(EPOCH_WEEKDAY * DAY_MS);
    // rem_euclid of a positive modulus is in 0..WEEK_MS.
    u64::try_from(local.rem_euclid(i128::from(WEEK_MS))).unwrap_or(0)
}

impl Session {
    /// Reads `day HH:MM-HH:MM` exactly (lower-case day, one space, no seconds).
    pub fn parse(text: &str) -> Result<Self, RuleError> {
        let bad = || RuleError::Session(text.to_owned());
        let (day, times) = text.split_once(' ').ok_or_else(bad)?;
        let day = DAYS.iter().position(|d| *d == day).ok_or_else(bad)?;
        let (from, to) = times.split_once('-').ok_or_else(bad)?;
        let (from, to) = (
            clock_minutes(from).ok_or_else(bad)?,
            clock_minutes(to).ok_or_else(bad)?,
        );
        if from == to {
            return Err(RuleError::EmptySession(text.to_owned()));
        }
        let day = u32::try_from(day).map_err(|_| bad())?;
        Ok(Self {
            start_min: day * DAY_MIN + from,
            len_min: (to + DAY_MIN - from) % DAY_MIN,
        })
    }

    /// Does the window hold this UTC time?
    pub fn contains(&self, utc_ms: u64, day_offset_ms: i64) -> bool {
        let start = u64::from(self.start_min) * 60_000;
        (week_ms(utc_ms, day_offset_ms) + WEEK_MS - start) % WEEK_MS
            < u64::from(self.len_min) * 60_000
    }

    /// Do two windows share a minute (a window may run past Sunday into Monday)?
    pub fn overlaps(&self, other: &Session) -> bool {
        let after = |a: &Session, b: &Session| (b.start_min + WEEK_MIN - a.start_min) % WEEK_MIN;
        after(self, other) < self.len_min || after(other, self) < other.len_min
    }
}

/// The canonical text, as [`Session::parse`] reads it.
impl fmt::Display for Session {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let day = DAYS
            .get(usize::try_from(self.start_min / DAY_MIN).unwrap_or(0))
            .copied()
            .unwrap_or("mon");
        let from = self.start_min % DAY_MIN;
        let to = (from + self.len_min) % DAY_MIN;
        write!(
            f,
            "{day} {:02}:{:02}-{:02}:{:02}",
            from / 60,
            from % 60,
            to / 60,
            to % 60
        )
    }
}

/// Reads every session and refuses overlapping ones. An empty list means no restriction.
pub fn parse_sessions<S: AsRef<str>>(texts: &[S]) -> Result<Vec<Session>, RuleError> {
    let mut out: Vec<Session> = Vec::with_capacity(texts.len());
    for text in texts {
        let session = Session::parse(text.as_ref())?;
        if let Some(earlier) = out.iter().find(|s| s.overlaps(&session)) {
            return Err(RuleError::Overlap(earlier.to_string(), session.to_string()));
        }
        out.push(session);
    }
    Ok(out)
}

/// The exact clock of counted games: `"5+3"` is 5 minutes and 3 seconds per move.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Control {
    pub minutes: u32,
    pub increment_s: u32,
}

impl Control {
    /// Reads `minutes+seconds` exactly: plain decimal numbers (no sign, no leading zero),
    /// minutes `0..=180`, seconds `0..=180`.
    pub fn parse(text: &str) -> Result<Self, RuleError> {
        let bad = || RuleError::Control(text.to_owned());
        let number = |part: &str, max: u32| {
            let plain = !part.is_empty()
                && part.len() <= 3
                && part.bytes().all(|b| b.is_ascii_digit())
                && (part == "0" || !part.starts_with('0'));
            plain
                .then(|| part.parse::<u32>().ok())
                .flatten()
                .filter(|n| *n <= max)
        };
        let (minutes, increment) = text.split_once('+').ok_or_else(bad)?;
        Ok(Self {
            minutes: number(minutes, MAX_CONTROL_MIN).ok_or_else(bad)?,
            increment_s: number(increment, MAX_CONTROL_INC_S).ok_or_else(bad)?,
        })
    }

    /// Initial time in centiseconds, as [`SeasonRow::initial_cs`].
    pub fn initial_cs(self) -> u32 {
        self.minutes * 6_000
    }

    /// Increment in centiseconds, as [`SeasonRow::increment_cs`].
    pub fn increment_cs(self) -> u32 {
        self.increment_s * 100
    }
}

/// The canonical text, as [`Control::parse`] reads it.
impl fmt::Display for Control {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}+{}", self.minutes, self.increment_s)
    }
}

/// A span whose games never count (a server incident, declared by the organiser): a game that
/// started at or after `from_ms` and before `to_ms` (UTC ms).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VoidWindow {
    pub from_ms: u64,
    pub to_ms: u64,
    /// Why, as published with the standings.
    pub reason: String,
}

impl VoidWindow {
    pub fn contains(&self, ms: u64) -> bool {
        (self.from_ms..self.to_ms).contains(&ms)
    }
}

/// The rules of one season. Frozen once the season has started (changing them changes every
/// standing retroactively), except [`exclude`](Self::exclude) and [`void`](Self::void), which
/// the organiser amends by design and which take effect by folding the season again.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SeasonRules {
    pub id: String,
    pub name: String,
    /// Perf code of the counted games.
    pub perf: u8,
    /// A game counts only if it started at or after `start_ms` (UTC ms)...
    pub start_ms: u64,
    /// ...and ended before `end_ms` (UTC ms).
    pub end_ms: u64,
    /// Counted games needed to be ranked.
    pub min_games: u32,
    /// Distinct opponents (in counted games) needed to be ranked.
    pub min_opponents: u32,
    /// Highest season RD (display scale, as of the player's last counted game) that is ranked.
    pub max_rd: u16,
    /// A ranked player has a counted game within this many days before now (or before
    /// `end_ms`, once the season is over).
    pub active_days: u32,
    /// Most counted games of the same pair on the same local day; later ones do not count.
    pub pair_day_cap: u32,
    /// Fewest plies of a counted game.
    pub min_plies: u32,
    /// Offset of the local day from UTC in milliseconds (UTC+7 is `25_200_000`).
    pub day_offset_ms: i64,
    /// Weekly windows of local time a counted game started in, never overlapping; empty: any
    /// time.
    pub sessions: Vec<Session>,
    /// The exact clock of counted games; `None`: any clock of the perf.
    pub time_control: Option<Control>,
    /// Disqualified users: no game they played counts, for either side. Amendable.
    pub exclude: BTreeSet<u64>,
    /// Spans whose games never count. Amendable.
    pub void: Vec<VoidWindow>,
}

impl SeasonRules {
    /// The frozen fields that differ between `self` and `other` (everything but `exclude` and
    /// `void`); empty when `other` is only an amendment of `self`.
    pub fn frozen_changes(&self, other: &SeasonRules) -> Vec<&'static str> {
        // Destructured in full: a new field does not compile until it is listed here.
        let SeasonRules {
            id,
            name,
            perf,
            start_ms,
            end_ms,
            min_games,
            min_opponents,
            max_rd,
            active_days,
            pair_day_cap,
            min_plies,
            day_offset_ms,
            sessions,
            time_control,
            exclude: _,
            void: _,
        } = self;
        [
            (*id != other.id, "id"),
            (*name != other.name, "name"),
            (*perf != other.perf, "perf"),
            (*start_ms != other.start_ms, "start_ms"),
            (*end_ms != other.end_ms, "end_ms"),
            (*min_games != other.min_games, "min_games"),
            (*min_opponents != other.min_opponents, "min_opponents"),
            (*max_rd != other.max_rd, "max_rd"),
            (*active_days != other.active_days, "active_days"),
            (*pair_day_cap != other.pair_day_cap, "pair_day_cap"),
            (*min_plies != other.min_plies, "min_plies"),
            (*day_offset_ms != other.day_offset_ms, "day_offset_ms"),
            (*sessions != other.sessions, "sessions"),
            (*time_control != other.time_control, "time_control"),
        ]
        .into_iter()
        .filter_map(|(changed, field)| changed.then_some(field))
        .collect()
    }
}

/// What the fold reads of one archived game (`Reader::season_rows`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SeasonRow {
    /// Archive commit order; rows are applied in ascending order.
    pub feed_seq: u64,
    pub game_id: u64,
    pub white: u64,
    pub black: u64,
    pub perf: u8,
    pub rated: bool,
    /// [`CreateRec::flags`](crate::codec::CreateRec::flags).
    pub flags: u8,
    pub plies: u32,
    /// The clock of the game, in centiseconds.
    pub initial_cs: u32,
    pub increment_cs: u32,
    pub start_ms: u64,
    pub end_ms: u64,
    pub outcome: Outcome,
}

/// Why [`SeasonState::apply`] did not count a row.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Skip {
    /// `feed_seq` at or below the last applied row: already folded.
    Seen,
    /// A casual game.
    Unrated,
    /// No result (aborted, never started).
    NoResult,
    /// Another perf than the season's.
    OtherPerf,
    /// Another clock than the season's `time_control`.
    OtherControl,
    /// Started before the season or ended at or after its end.
    OutsideWindow,
    /// Started inside a void window.
    Void,
    /// Started outside every session window.
    OutsideSession,
    /// From a challenge or a rematch.
    Origin,
    /// Fewer plies than `min_plies`.
    Short,
    /// Both sides are the same user.
    SelfPlay,
    /// A side is a disqualified user.
    Excluded,
    /// The pair already played `pair_day_cap` counted games that local day.
    PairCap,
    /// The Glicko-2 update refused the input (never happens from season ratings, which always
    /// validate; kept total so a bad row can never poison the fold).
    Rating,
}

impl Skip {
    /// Every reason a row read for the first time can be skipped for (not [`Skip::Seen`]), in
    /// the order the rules are checked.
    pub const COUNTED: [Skip; 13] = [
        Skip::Unrated,
        Skip::NoResult,
        Skip::OtherPerf,
        Skip::OtherControl,
        Skip::OutsideWindow,
        Skip::Void,
        Skip::OutsideSession,
        Skip::Origin,
        Skip::Short,
        Skip::SelfPlay,
        Skip::Excluded,
        Skip::PairCap,
        Skip::Rating,
    ];

    /// The reason's name in the standings (`skipped`).
    pub const fn name(self) -> &'static str {
        match self {
            Skip::Seen => "seen",
            Skip::Unrated => "unrated",
            Skip::NoResult => "no_result",
            Skip::OtherPerf => "other_perf",
            Skip::OtherControl => "other_control",
            Skip::OutsideWindow => "outside_window",
            Skip::Void => "void",
            Skip::OutsideSession => "outside_session",
            Skip::Origin => "origin",
            Skip::Short => "short",
            Skip::SelfPlay => "self_play",
            Skip::Excluded => "excluded",
            Skip::PairCap => "pair_cap",
            Skip::Rating => "rating",
        }
    }

    /// Position in [`Skip::COUNTED`]; `None` for [`Skip::Seen`].
    fn slot(self) -> Option<usize> {
        Skip::COUNTED.iter().position(|s| *s == self)
    }
}

/// The result of [`SeasonState::apply`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[must_use]
pub enum Applied {
    Counted,
    Skipped(Skip),
}

/// One player's season so far.
#[derive(Debug, Clone, PartialEq)]
struct Player {
    rating: Rating,
    /// Distinct opponents of counted games, at most `min_opponents` of them.
    opponents: Vec<u64>,
    /// Latest `end_ms` of a counted game.
    last_ms: u64,
}

/// A player in the standings.
#[derive(Debug, Clone, PartialEq)]
pub struct Entry {
    pub user: u64,
    /// Season rating as of the player's last counted game (RD not inflated since).
    pub rating: Rating,
    /// Counted games.
    pub games: u32,
    /// Distinct opponents, counted up to `min_opponents` only.
    pub opponents: u32,
    /// `end_ms` of the latest counted game.
    pub last_ms: u64,
}

/// The eligibility conditions an unranked player does not meet yet.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct Missing {
    /// Fewer than `min_games` counted games.
    pub games: bool,
    /// Fewer than `min_opponents` distinct opponents.
    pub opponents: bool,
    /// Season RD above `max_rd`.
    pub rd: bool,
    /// No counted game within `active_days`.
    pub inactive: bool,
}

impl Missing {
    fn any(self) -> bool {
        self.games || self.opponents || self.rd || self.inactive
    }
}

/// A player who is not ranked, with what is missing.
#[derive(Debug, Clone, PartialEq)]
pub struct Pending {
    pub entry: Entry,
    pub missing: Missing,
}

/// The season table at one instant.
#[derive(Debug, Clone, PartialEq, Default)]
pub struct Standings {
    /// Ranked players, best first: rating desc, more games, lower RD, lower user id. The rank
    /// of an entry is its index plus one.
    pub eligible: Vec<Entry>,
    /// Everyone else with at least one counted game, in the same order.
    pub ineligible: Vec<Pending>,
}

/// The fold of one season over archived games.
#[derive(Debug, Clone, PartialEq)]
pub struct SeasonState {
    rules: SeasonRules,
    last_seq: u64,
    counted: u64,
    /// Rows skipped per reason, by position in [`Skip::COUNTED`].
    skipped: [u64; Skip::COUNTED.len()],
    players: HashMap<u64, Player>,
    /// Counted games per `(lower user, higher user, local day)`, for the two newest local days.
    pairs: HashMap<(u64, u64, i64), u32>,
    /// Local day of the newest counted game.
    newest_day: i64,
}

fn white_score(outcome: Outcome) -> Option<Score> {
    match outcome {
        Outcome::White => Some(Score::Win),
        Outcome::Black => Some(Score::Loss),
        Outcome::Draw => Some(Score::Draw),
        Outcome::None => None,
    }
}

fn rank_order(a: &Entry, b: &Entry) -> Ordering {
    b.rating
        .mu_display
        .total_cmp(&a.rating.mu_display)
        .then(b.games.cmp(&a.games))
        .then(a.rating.rd.total_cmp(&b.rating.rd))
        .then(a.user.cmp(&b.user))
}

impl SeasonState {
    /// An empty season: no row applied yet.
    pub fn new(rules: SeasonRules) -> Self {
        Self {
            rules,
            last_seq: 0,
            counted: 0,
            skipped: [0; Skip::COUNTED.len()],
            players: HashMap::new(),
            pairs: HashMap::new(),
            newest_day: i64::MIN,
        }
    }

    pub fn rules(&self) -> &SeasonRules {
        &self.rules
    }

    /// `feed_seq` of the last applied row (0 before the first): continue reading after it.
    pub fn last_seq(&self) -> u64 {
        self.last_seq
    }

    /// Games counted so far.
    pub fn counted(&self) -> u64 {
        self.counted
    }

    /// Rows skipped so far per reason, every reason of [`Skip::COUNTED`] in its order (zeros
    /// included). A row delivered twice is skipped once.
    pub fn skipped(&self) -> impl Iterator<Item = (Skip, u64)> + '_ {
        Skip::COUNTED.into_iter().zip(self.skipped.iter().copied())
    }

    /// The local day (days since the epoch, shifted by `day_offset_ms`) of a UTC time.
    pub fn local_day(&self, ms: u64) -> i64 {
        i64::try_from(ms)
            .unwrap_or(i64::MAX)
            .saturating_add(self.rules.day_offset_ms)
            .div_euclid(DAY_MS as i64)
    }

    /// Folds one archived game. Rows must come in ascending `feed_seq`; a row at or below
    /// [`last_seq`](Self::last_seq) is ignored, so re-reading an overlapping page is harmless.
    ///
    /// The pair cap counts games of the newest two local days. A game whose local day is older
    /// than that (only a game archived more than a day late, after a crash) is checked against
    /// a count of zero and not recorded; replay and live fold see the same order, so they still
    /// agree.
    pub fn apply(&mut self, row: &SeasonRow) -> Applied {
        if row.feed_seq <= self.last_seq {
            return Applied::Skipped(Skip::Seen);
        }
        self.last_seq = row.feed_seq;
        match self.count(row) {
            Ok(()) => {
                self.counted += 1;
                Applied::Counted
            }
            Err(skip) => {
                if let Some(n) = skip.slot().and_then(|i| self.skipped.get_mut(i)) {
                    *n += 1;
                }
                Applied::Skipped(skip)
            }
        }
    }

    fn count(&mut self, row: &SeasonRow) -> Result<(), Skip> {
        let rules = &self.rules;
        if !row.rated {
            return Err(Skip::Unrated);
        }
        let score = white_score(row.outcome).ok_or(Skip::NoResult)?;
        if row.perf != rules.perf {
            return Err(Skip::OtherPerf);
        }
        if rules.time_control.is_some_and(|c| {
            c.initial_cs() != row.initial_cs || c.increment_cs() != row.increment_cs
        }) {
            return Err(Skip::OtherControl);
        }
        if row.start_ms < rules.start_ms || row.end_ms >= rules.end_ms {
            return Err(Skip::OutsideWindow);
        }
        if rules.void.iter().any(|v| v.contains(row.start_ms)) {
            return Err(Skip::Void);
        }
        if !rules.sessions.is_empty()
            && !rules
                .sessions
                .iter()
                .any(|s| s.contains(row.start_ms, rules.day_offset_ms))
        {
            return Err(Skip::OutsideSession);
        }
        if row.flags & (FLAG_CHALLENGE | FLAG_REMATCH) != 0 {
            return Err(Skip::Origin);
        }
        if row.plies < rules.min_plies {
            return Err(Skip::Short);
        }
        if row.white == row.black {
            return Err(Skip::SelfPlay);
        }
        if rules.exclude.contains(&row.white) || rules.exclude.contains(&row.black) {
            return Err(Skip::Excluded);
        }
        let day = self.local_day(row.end_ms);
        let pair = (row.white.min(row.black), row.white.max(row.black), day);
        if self.pairs.get(&pair).copied().unwrap_or(0) >= self.rules.pair_day_cap {
            return Err(Skip::PairCap);
        }
        let initial = Player {
            rating: Rating::initial(),
            opponents: Vec::new(),
            last_ms: 0,
        };
        let white = self.players.get(&row.white).unwrap_or(&initial);
        let black = self.players.get(&row.black).unwrap_or(&initial);
        let (w, b) = update_pair(&white.rating, &black.rating, score, row.end_ms)
            .map_err(|_| Skip::Rating)?;

        let cap = usize::try_from(self.rules.min_opponents).unwrap_or(usize::MAX);
        for (user, opponent, rating) in
            [(row.white, row.black, w.new), (row.black, row.white, b.new)]
        {
            let p = self.players.entry(user).or_insert_with(|| initial.clone());
            p.rating = rating;
            p.last_ms = p.last_ms.max(row.end_ms);
            if p.opponents.len() < cap && !p.opponents.contains(&opponent) {
                p.opponents.push(opponent);
            }
        }
        if day > self.newest_day {
            self.newest_day = day;
            let keep_from = day.saturating_sub(1);
            self.pairs.retain(|&(_, _, d), _| d >= keep_from);
        }
        if day >= self.newest_day.saturating_sub(1) {
            *self.pairs.entry(pair).or_insert(0) += 1;
        }
        Ok(())
    }

    /// The table at `now_ms`. Activity is measured back from `now_ms`, or from `end_ms` once the
    /// season is over, so final standings do not decay.
    pub fn standings(&self, now_ms: u64) -> Standings {
        let rules = &self.rules;
        let since = now_ms
            .min(rules.end_ms)
            .saturating_sub(u64::from(rules.active_days).saturating_mul(DAY_MS));
        let mut out = Standings::default();
        for (&user, p) in &self.players {
            let entry = Entry {
                user,
                rating: p.rating,
                games: p.rating.nb,
                opponents: u32::try_from(p.opponents.len()).unwrap_or(u32::MAX),
                last_ms: p.last_ms,
            };
            let missing = Missing {
                games: entry.games < rules.min_games,
                opponents: entry.opponents < rules.min_opponents,
                rd: entry.rating.rd > f64::from(rules.max_rd),
                inactive: entry.last_ms < since,
            };
            if missing.any() {
                out.ineligible.push(Pending { entry, missing });
            } else {
                out.eligible.push(entry);
            }
        }
        out.eligible.sort_by(rank_order);
        out.ineligible
            .sort_by(|a, b| rank_order(&a.entry, &b.entry));
        out
    }
}

#[cfg(test)]
mod tests {
    use proptest::prelude::*;

    use super::*;

    const START: u64 = 1_000 * DAY_MS;
    const OFFSET: i64 = 25_200_000;

    fn rules() -> SeasonRules {
        SeasonRules {
            id: "s1".into(),
            name: "Season 1".into(),
            perf: 2,
            start_ms: START,
            end_ms: START + 30 * DAY_MS,
            min_games: 3,
            min_opponents: 2,
            max_rd: 500,
            active_days: 14,
            pair_day_cap: 2,
            min_plies: 10,
            day_offset_ms: OFFSET,
            sessions: Vec::new(),
            time_control: None,
            exclude: BTreeSet::new(),
            void: Vec::new(),
        }
    }

    /// A counting game: rated, season perf, inside the window, from the pool, long enough.
    fn row(seq: u64, white: u64, black: u64, outcome: Outcome, end_ms: u64) -> SeasonRow {
        SeasonRow {
            feed_seq: seq,
            game_id: seq,
            white,
            black,
            perf: 2,
            rated: true,
            flags: 0,
            plies: 40,
            initial_cs: 30_000,
            increment_cs: 200,
            start_ms: end_ms - 600_000,
            end_ms,
            outcome,
        }
    }

    fn at(hours: u64) -> u64 {
        START + hours * 3_600_000
    }

    #[test]
    fn a_counted_game_rates_both_sides_from_1500() {
        let mut s = SeasonState::new(rules());
        assert_eq!(
            s.apply(&row(1, 1, 2, Outcome::White, at(1))),
            Applied::Counted
        );
        let t = s.standings(at(2));
        let all: Vec<_> = t.ineligible.iter().map(|p| &p.entry).collect();
        assert_eq!(all.len(), 2);
        assert_eq!(all[0].user, 1);
        assert!(all[0].rating.mu_display > 1500.0 && all[1].rating.mu_display < 1500.0);
        assert_eq!(
            (all[0].games, all[0].opponents, all[0].last_ms),
            (1, 1, at(1))
        );
        assert_eq!((s.counted(), s.last_seq()), (1, 1));
    }

    #[test]
    fn each_exclusion_rule_skips_the_game_and_leaves_the_state() {
        let base = row(1, 1, 2, Outcome::White, at(1));
        let cases: [(SeasonRow, Skip); 9] = [
            (
                SeasonRow {
                    rated: false,
                    ..base
                },
                Skip::Unrated,
            ),
            (
                SeasonRow {
                    outcome: Outcome::None,
                    ..base
                },
                Skip::NoResult,
            ),
            (SeasonRow { perf: 3, ..base }, Skip::OtherPerf),
            (
                SeasonRow {
                    start_ms: START - 1,
                    ..base
                },
                Skip::OutsideWindow,
            ),
            (
                SeasonRow {
                    end_ms: START + 30 * DAY_MS,
                    ..base
                },
                Skip::OutsideWindow,
            ),
            (
                SeasonRow {
                    flags: FLAG_CHALLENGE,
                    ..base
                },
                Skip::Origin,
            ),
            (
                SeasonRow {
                    flags: FLAG_REMATCH,
                    ..base
                },
                Skip::Origin,
            ),
            (SeasonRow { plies: 9, ..base }, Skip::Short),
            (SeasonRow { black: 1, ..base }, Skip::SelfPlay),
        ];
        for (r, skip) in &cases {
            let mut s = SeasonState::new(rules());
            assert_eq!(s.apply(r), Applied::Skipped(*skip), "{skip:?}");
            assert_eq!(s.standings(at(2)), Standings::default());
            assert_eq!((s.counted(), s.last_seq()), (0, 1));
        }
        // The edges count: unknown flag bits, exactly `min_plies`, a start exactly at the season
        // start, an end one millisecond before the season end.
        let mut s = SeasonState::new(rules());
        let first = SeasonRow {
            flags: 0b100,
            plies: 10,
            start_ms: START,
            ..base
        };
        assert_eq!(s.apply(&first), Applied::Counted);
        let last = SeasonRow {
            feed_seq: 2,
            end_ms: START + 30 * DAY_MS - 1,
            ..base
        };
        assert_eq!(s.apply(&last), Applied::Counted);
    }

    #[test]
    fn a_row_already_folded_is_ignored() {
        let mut s = SeasonState::new(rules());
        let r = row(5, 1, 2, Outcome::Draw, at(1));
        assert_eq!(s.apply(&r), Applied::Counted);
        let before = s.clone();
        assert_eq!(s.apply(&r), Applied::Skipped(Skip::Seen));
        assert_eq!(
            s.apply(&row(4, 1, 3, Outcome::Draw, at(1))),
            Applied::Skipped(Skip::Seen)
        );
        assert_eq!(s, before);
    }

    #[test]
    fn the_pair_cap_counts_per_local_day_in_either_colour() {
        let mut s = SeasonState::new(rules());
        // Local midnight (UTC+7) is 17:00 UTC; START is UTC midnight.
        assert_eq!(
            s.apply(&row(1, 1, 2, Outcome::White, at(1))),
            Applied::Counted
        );
        assert_eq!(
            s.apply(&row(2, 2, 1, Outcome::White, at(2))),
            Applied::Counted
        );
        assert_eq!(
            s.apply(&row(3, 1, 2, Outcome::Draw, at(16))),
            Applied::Skipped(Skip::PairCap)
        );
        // Another pair is not affected.
        assert_eq!(
            s.apply(&row(4, 1, 3, Outcome::Draw, at(16))),
            Applied::Counted
        );
        // 17:00 UTC is the next local day.
        assert_eq!(
            s.apply(&row(5, 1, 2, Outcome::Draw, at(17))),
            Applied::Counted
        );
        assert_eq!(s.local_day(at(16)) + 1, s.local_day(at(17)));
        assert_eq!(s.players[&1].rating.nb, 4);
        assert_eq!(s.counted(), 4);
    }

    #[test]
    fn pair_counts_keep_only_the_two_newest_days() {
        let mut s = SeasonState::new(rules());
        for day in 0..10u64 {
            let end = at(day * 24 + 18);
            assert_eq!(
                s.apply(&row(day + 1, 1, 2, Outcome::Draw, end)),
                Applied::Counted
            );
        }
        assert!(s.pairs.len() <= 2);
        // A game of the newest-but-one day still sees its count.
        let day8 = at(8 * 24 + 18);
        assert_eq!(
            s.apply(&row(11, 1, 2, Outcome::Draw, day8)),
            Applied::Counted
        );
        assert_eq!(
            s.apply(&row(12, 1, 2, Outcome::Draw, day8)),
            Applied::Skipped(Skip::PairCap)
        );
    }

    #[test]
    fn opponents_are_capped_at_the_minimum() {
        let mut s = SeasonState::new(rules());
        for (seq, opp) in [(1, 2), (2, 2), (3, 3), (4, 4), (5, 5)] {
            assert_eq!(
                s.apply(&row(seq, 1, opp, Outcome::Draw, at(seq))),
                Applied::Counted
            );
        }
        assert_eq!(s.players[&1].opponents, vec![2, 3]);
    }

    fn played(
        s: &mut SeasonState,
        seq: &mut u64,
        white: u64,
        black: u64,
        outcome: Outcome,
        ms: u64,
    ) {
        *seq += 1;
        assert_eq!(
            s.apply(&row(*seq, white, black, outcome, ms)),
            Applied::Counted
        );
    }

    #[test]
    fn eligibility_needs_games_opponents_rd_and_activity() {
        let mut s = SeasonState::new(rules());
        let mut seq = 0;
        // 1: three games, two opponents. 2: two games. 3: two games, one opponent. 4: one game.
        played(&mut s, &mut seq, 1, 2, Outcome::White, at(1));
        played(&mut s, &mut seq, 1, 3, Outcome::White, at(2));
        played(&mut s, &mut seq, 3, 1, Outcome::Draw, at(3));
        played(&mut s, &mut seq, 2, 4, Outcome::Draw, at(4));
        let now = at(5);
        let t = s.standings(now);
        assert_eq!(
            t.eligible.iter().map(|e| e.user).collect::<Vec<_>>(),
            vec![1]
        );
        let missing: HashMap<u64, Missing> = t
            .ineligible
            .iter()
            .map(|p| (p.entry.user, p.missing))
            .collect();
        assert!(missing[&2].games && !missing[&2].opponents);
        assert!(missing[&3].games && missing[&3].opponents);
        assert!(missing[&4].games && missing[&4].opponents);

        // RD edge: a cap at or above the RD is met, a cap below it is not.
        let rd = t.eligible[0].rating.rd;
        let mut tight = s.clone();
        tight.rules.max_rd = rd.ceil() as u16;
        assert_eq!(tight.standings(now).eligible.len(), 1);
        tight.rules.max_rd = rd.floor() as u16 - 1;
        let t2 = tight.standings(now);
        assert!(t2.eligible.is_empty());
        assert!(
            t2.ineligible
                .iter()
                .any(|p| p.entry.user == 1 && p.missing.rd)
        );

        // Activity edge: a game exactly active_days ago is active, a millisecond more is not.
        let last = at(3);
        let window = 14 * DAY_MS;
        assert_eq!(s.standings(last + window).eligible.len(), 1);
        let late = s.standings(last + window + 1);
        assert!(late.eligible.is_empty());
        assert!(
            late.ineligible
                .iter()
                .any(|p| p.entry.user == 1 && p.missing.inactive)
        );
    }

    #[test]
    fn final_standings_measure_activity_from_the_season_end() {
        let mut s = SeasonState::new(rules());
        let mut seq = 0;
        let near_end = START + 29 * DAY_MS;
        played(&mut s, &mut seq, 1, 2, Outcome::White, near_end);
        played(&mut s, &mut seq, 1, 3, Outcome::White, near_end + 1);
        played(&mut s, &mut seq, 3, 1, Outcome::Draw, near_end + 2);
        let a_year_later = START + 400 * DAY_MS;
        assert_eq!(
            s.standings(a_year_later)
                .eligible
                .iter()
                .map(|e| e.user)
                .collect::<Vec<_>>(),
            vec![1]
        );
    }

    #[test]
    fn ranking_breaks_ties_by_games_then_rd_then_user() {
        let e = |user, mu, games, rd| Entry {
            user,
            rating: Rating {
                mu_display: mu,
                rd,
                nb: games,
                ..Rating::initial()
            },
            games,
            opponents: 2,
            last_ms: 0,
        };
        let mut v = [
            e(5, 1600.0, 3, 80.0),
            e(4, 1600.0, 3, 80.0),
            e(3, 1600.0, 3, 70.0),
            e(2, 1600.0, 4, 90.0),
            e(1, 1500.0, 9, 50.0),
            e(6, 1700.0, 3, 100.0),
        ];
        v.sort_by(rank_order);
        assert_eq!(
            v.iter().map(|e| e.user).collect::<Vec<_>>(),
            vec![6, 2, 3, 4, 5, 1]
        );
    }

    const HOUR: u64 = 3_600_000;

    #[test]
    fn sessions_are_read_strictly_and_print_back_the_same() {
        for text in [
            "tue 20:00-22:00",
            "sat 23:00-01:00",
            "sun 22:00-00:00",
            "mon 00:00-23:59",
            "thu 00:01-00:00",
        ] {
            assert_eq!(Session::parse(text).unwrap().to_string(), text);
        }
        assert_eq!(
            Session::parse("sat 23:00-01:00").unwrap(),
            Session {
                start_min: 5 * DAY_MIN + 23 * 60,
                len_min: 120
            }
        );
        for text in [
            "",
            "Tue 20:00-22:00",
            "tuesday 20:00-22:00",
            "tue  20:00-22:00",
            "tue 20:00 - 22:00",
            "tue 20:00-22:00 ",
            " tue 20:00-22:00",
            "tue 8:00-10:00",
            "tue 24:00-01:00",
            "tue 20:60-21:00",
            "tue 20:00",
            "tue 20:00-22:00-23:00",
            "tue 20:00:00-22:00",
            "tue +1:00-02:00",
            "tue 2O:00-22:00",
        ] {
            assert_eq!(
                Session::parse(text),
                Err(RuleError::Session(text.to_owned())),
                "{text:?}"
            );
        }
        assert_eq!(
            Session::parse("tue 20:00-20:00"),
            Err(RuleError::EmptySession("tue 20:00-20:00".to_owned()))
        );
    }

    #[test]
    fn a_session_holds_local_times_from_its_start_to_before_its_end_every_week() {
        // START is a Wednesday 00:00 UTC, 07:00 at UTC+7: local Monday 00:00 is 2 days 7 h
        // earlier.
        let monday = START - 2 * DAY_MS - 7 * HOUR;
        assert_eq!(week_ms(monday, OFFSET), 0);
        let evening = Session::parse("tue 20:00-22:00").unwrap();
        let tue_20 = monday + DAY_MS + 20 * HOUR;
        assert!(evening.contains(tue_20, OFFSET));
        assert!(evening.contains(tue_20 + 2 * HOUR - 1, OFFSET));
        assert!(
            !evening.contains(tue_20 + 2 * HOUR, OFFSET),
            "end is exclusive"
        );
        assert!(!evening.contains(tue_20 - 1, OFFSET));
        assert!(evening.contains(tue_20 + 3 * WEEK_MS, OFFSET), "every week");
        assert!(!evening.contains(tue_20, 0), "the offset moves the window");

        // A window crossing midnight, and one crossing from Sunday into Monday.
        let late = Session::parse("sat 23:00-01:00").unwrap();
        let sat_23 = monday + 5 * DAY_MS + 23 * HOUR;
        assert!(late.contains(sat_23, OFFSET) && late.contains(sat_23 + 2 * HOUR - 1, OFFSET));
        assert!(!late.contains(sat_23 + 2 * HOUR, OFFSET) && !late.contains(sat_23 - 1, OFFSET));
        let wrap = Session::parse("sun 23:00-01:00").unwrap();
        assert!(wrap.contains(monday + 30 * 60_000, OFFSET), "Monday 00:30");
        assert!(
            wrap.contains(monday + 7 * DAY_MS - 30 * 60_000, OFFSET),
            "Sunday 23:30"
        );
        assert!(!wrap.contains(monday + HOUR, OFFSET));
        assert!(!wrap.contains(monday + 7 * DAY_MS - HOUR - 1, OFFSET));
    }

    #[test]
    fn overlapping_sessions_are_refused_and_touching_ones_are_not() {
        assert_eq!(parse_sessions::<&str>(&[]), Ok(Vec::new()));
        let week = [
            "tue 20:00-22:00",
            "thu 20:00-22:00",
            "sat 20:00-22:30",
            "sun 15:00-17:00",
        ];
        assert_eq!(parse_sessions(&week).unwrap().len(), 4);
        assert!(parse_sessions(&["sun 23:00-01:00", "mon 01:00-02:00", "sun 22:00-23:00"]).is_ok());
        for (a, b) in [
            ("tue 20:00-22:00", "tue 20:00-22:00"),
            ("tue 20:00-22:00", "tue 21:59-23:00"),
            ("tue 21:00-21:30", "tue 20:00-22:00"),
            ("sun 23:00-01:00", "mon 00:30-02:00"),
            ("mon 00:30-02:00", "sun 23:00-01:00"),
            ("sat 23:00-01:00", "sun 00:59-03:00"),
        ] {
            assert_eq!(
                parse_sessions(&[a, b]),
                Err(RuleError::Overlap(a.to_owned(), b.to_owned())),
                "{a} / {b}"
            );
        }
        assert!(matches!(
            parse_sessions(&["tue 20:00-22:00", "nope"]),
            Err(RuleError::Session(_))
        ));
    }

    #[test]
    fn time_controls_are_read_strictly() {
        let c = Control::parse("5+3").unwrap();
        assert_eq!((c.initial_cs(), c.increment_cs()), (30_000, 300));
        assert_eq!(c.to_string(), "5+3");
        assert_eq!(Control::parse("0+1").unwrap().initial_cs(), 0);
        assert!(Control::parse("180+180").is_ok());
        for text in [
            "", "5", "5+", "+3", "5 +3", "5+ 3", "05+3", "5+03", "181+0", "5+181", "-5+3", "5+3+1",
            "5.5+3", "5+3s", "1000+0",
        ] {
            assert_eq!(
                Control::parse(text),
                Err(RuleError::Control(text.to_owned())),
                "{text:?}"
            );
        }
    }

    #[test]
    fn contest_rules_skip_games_and_every_skip_is_counted() {
        let mut r = rules();
        // at(h) is Wednesday 07:00 local plus h hours; row() starts 10 minutes before its end.
        r.sessions = parse_sessions(&["wed 07:00-12:00"]).unwrap();
        r.time_control = Some(Control::parse("5+2").unwrap());
        r.exclude = BTreeSet::from([9]);
        r.void = vec![VoidWindow {
            from_ms: at(3),
            to_ms: at(4),
            reason: "server incident".into(),
        }];
        let mut s = SeasonState::new(r);
        let base = row(1, 1, 2, Outcome::White, at(1));
        assert_eq!(s.apply(&base), Applied::Counted);
        let cases = [
            (
                SeasonRow {
                    increment_cs: 300,
                    ..base
                },
                Skip::OtherControl,
            ),
            (
                SeasonRow {
                    initial_cs: 18_000,
                    ..base
                },
                Skip::OtherControl,
            ),
            (row(0, 1, 2, Outcome::White, at(3) + 600_000), Skip::Void),
            (
                row(0, 1, 2, Outcome::White, at(4) + 600_000 - 1),
                Skip::Void,
            ),
            (row(0, 1, 2, Outcome::White, at(6)), Skip::OutsideSession),
            (row(0, 9, 2, Outcome::White, at(2)), Skip::Excluded),
            (row(0, 2, 9, Outcome::Black, at(2)), Skip::Excluded),
            // Void and excluded: the first rule in order names it.
            (row(0, 9, 2, Outcome::White, at(3) + 600_000), Skip::Void),
        ];
        for (i, (r, skip)) in cases.iter().enumerate() {
            let r = SeasonRow {
                feed_seq: i as u64 + 2,
                ..*r
            };
            assert_eq!(s.apply(&r), Applied::Skipped(*skip), "case {i}");
        }
        // Just after the void window and just inside the session still count.
        assert_eq!(
            s.apply(&row(20, 1, 3, Outcome::Draw, at(4) + 600_000)),
            Applied::Counted
        );
        assert_eq!(s.counted(), 2);
        assert!(
            !s.players.contains_key(&9),
            "a disqualified player is never rated"
        );
        assert_eq!(s.players[&2].rating.nb, 1, "nor are games against them");
        let skipped: HashMap<&str, u64> = s
            .skipped()
            .filter(|(_, n)| *n > 0)
            .map(|(k, n)| (k.name(), n))
            .collect();
        assert_eq!(
            skipped,
            HashMap::from([
                ("other_control", 2),
                ("void", 3),
                ("outside_session", 1),
                ("excluded", 2)
            ])
        );
        assert_eq!(s.skipped().count(), Skip::COUNTED.len());
        // A row seen again is not counted as skipped twice.
        let _ = s.apply(&row(5, 1, 2, Outcome::White, at(6)));
        assert_eq!(s.skipped().map(|(_, n)| n).sum::<u64>(), 8);
    }

    #[test]
    fn only_exclusions_and_void_windows_are_amendments() {
        let r = rules();
        let mut amended = r.clone();
        amended.exclude.insert(7);
        amended.void.push(VoidWindow {
            from_ms: 1,
            to_ms: 2,
            reason: "x".into(),
        });
        assert!(r.frozen_changes(&amended).is_empty());
        let mut changed = amended.clone();
        changed.sessions = parse_sessions(&["mon 10:00-11:00"]).unwrap();
        changed.time_control = Some(Control::parse("5+3").unwrap());
        changed.min_games += 1;
        assert_eq!(
            r.frozen_changes(&changed),
            vec!["min_games", "sessions", "time_control"]
        );
    }

    fn arb_rows() -> impl Strategy<Value = Vec<SeasonRow>> {
        let outcome = prop_oneof![
            Just(Outcome::White),
            Just(Outcome::Black),
            Just(Outcome::Draw),
            Just(Outcome::None),
        ];
        prop::collection::vec(
            (
                1..6u64,
                1..6u64,
                1..3u8,
                prop::bool::weighted(0.9),
                0..4u8,
                0..30u32,
                0..(40 * 24u64),
                outcome,
            ),
            0..120,
        )
        .prop_map(|items| {
            items
                .into_iter()
                .enumerate()
                .map(
                    |(i, (white, black, perf, rated, flags, plies, hour, outcome))| {
                        // Hours from a day before the start to past the end; mostly ascending, as
                        // commit order is, with some games archived late.
                        let end_ms = START - DAY_MS + hour * 3_600_000 / 8 + i as u64 * 3_600_000;
                        SeasonRow {
                            feed_seq: i as u64 + 1,
                            game_id: i as u64 + 1,
                            white,
                            black,
                            perf,
                            rated,
                            flags,
                            plies,
                            initial_cs: 30_000,
                            increment_cs: if hour % 5 == 0 { 0 } else { 200 },
                            start_ms: end_ms.saturating_sub(600_000),
                            end_ms,
                            outcome,
                        }
                    },
                )
                .collect()
        })
    }

    proptest! {
        /// Folding a prefix, then the rest re-read from any earlier point (an overlapping page),
        /// equals one full replay.
        #[test]
        fn a_full_replay_equals_an_incremental_fold(
            rows in arb_rows(),
            split in any::<prop::sample::Index>(),
            back in any::<prop::sample::Index>(),
            now_h in 0..(40 * 24u64),
            contest in any::<bool>(),
        ) {
            let mut r = rules();
            r.end_ms = START + 6 * DAY_MS;
            r.min_plies = 5;
            r.min_games = 2;
            if contest {
                r.sessions =
                    parse_sessions(&["mon 02:00-20:00", "wed 06:00-23:00", "sun 18:00-02:00"])
                        .unwrap();
                r.time_control = Some(Control::parse("5+2").unwrap());
                r.exclude = BTreeSet::from([4]);
                r.void = vec![VoidWindow { from_ms: START + DAY_MS, to_ms: START + 2 * DAY_MS, reason: "incident".into() }];
            }
            let mut full = SeasonState::new(r.clone());
            for row in &rows {
                let _ = full.apply(row);
            }
            let k = split.index(rows.len() + 1);
            let j = back.index(k + 1);
            let mut live = SeasonState::new(r);
            for row in &rows[..k] {
                let _ = live.apply(row);
            }
            for row in &rows[j..] {
                let _ = live.apply(row);
            }
            let now = START + now_h * 3_600_000;
            prop_assert_eq!(live.standings(now), full.standings(now));
            prop_assert_eq!(&live, &full);
            let total: u32 = full.players.values().map(|p| p.rating.nb).sum();
            prop_assert_eq!(u64::from(total), 2 * full.counted());
            let skipped: u64 = full.skipped().map(|(_, n)| n).sum();
            prop_assert_eq!(full.counted() + skipped, rows.len() as u64);
            prop_assert!(!full.players.contains_key(&4) || !contest);
            // Five users make ten pairs, kept for two local days.
            prop_assert!(full.pairs.len() <= 20);
        }
    }
}
