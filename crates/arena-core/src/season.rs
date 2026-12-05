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

use std::{cmp::Ordering, collections::HashMap};

use crate::{
    codec::{FLAG_CHALLENGE, FLAG_REMATCH, Outcome},
    glicko2::{Rating, Score, update_pair},
};

/// One day in milliseconds.
pub const DAY_MS: u64 = 86_400_000;

/// The rules of one season. Frozen once the season has started: changing them changes every
/// standing retroactively.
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
    /// Started before the season or ended at or after its end.
    OutsideWindow,
    /// From a challenge or a rematch.
    Origin,
    /// Fewer plies than `min_plies`.
    Short,
    /// Both sides are the same user.
    SelfPlay,
    /// The pair already played `pair_day_cap` counted games that local day.
    PairCap,
    /// The Glicko-2 update refused the input (never happens from season ratings, which always
    /// validate; kept total so a bad row can never poison the fold).
    Rating,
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
            Err(skip) => Applied::Skipped(skip),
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
        if row.start_ms < rules.start_ms || row.end_ms >= rules.end_ms {
            return Err(Skip::OutsideWindow);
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
        ) {
            let mut r = rules();
            r.end_ms = START + 6 * DAY_MS;
            r.min_plies = 5;
            r.min_games = 2;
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
            // Five users make ten pairs, kept for two local days.
            prop_assert!(full.pairs.len() <= 20);
        }
    }
}
