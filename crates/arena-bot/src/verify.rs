//! The verifier: the ledger against the server's archive, feed, ratings and metrics. A run
//! feeds it game by game ([`Verifier::add`], so a long soak never holds more than the live
//! games in memory) and ends with [`Verifier::finish`], which adds the checks that need every
//! game at once. The checks are numbered as in the slice brief:
//!
//! * `a` result and archive: every game that got an `end` is archived with the same status and
//!   result, once, and appears once in the commit-ordered feed with contiguous `seq`;
//! * `b` moves: every move acked more than the loss window before a kill is archived at its
//!   ply, the archived moves are the moves the views saw and replay as a legal game, and the
//!   archived clocks are the acked ones;
//! * `c` wire order: `v` increases, no frame after `end`, one `end` (checked online by the
//!   ledger);
//! * `d` clocks (checked online by the ledger);
//! * `e` ratings: one change per side per rated game, equal to an independent Glicko-2
//!   recomputation in commit order, and the stored rows of a sample of users;
//! * `f` accounting: created = archived + live;
//! * `g` crash: every game live at a kill ends normally or by a documented rule, none vanishes;
//! * `h` metrics: nothing quarantined, no panic, journal and rotation healthy.

use std::collections::{BTreeMap, HashMap, HashSet};

use arena_core::game::{Cmd, Game, Status, parse_uci};
use arena_core::glicko2::{DEFAULT_RATING, RATING_FLOOR, RATING_MAX, Rating, Score, update_pair};
use serde::{Deserialize, Serialize};

use crate::archive::{Archived, FeedItem, Metrics, RatingRow, RatingState};
use crate::frames::Side;
use crate::ledger::{GameRec, Kill, Violation};

const KEEP_VIOLATIONS: usize = 500;

#[derive(Clone, Debug)]
pub struct Opts {
    /// Moves acked within this many ms before a kill's death (`Kill::bound_ms`) may be lost
    /// (docs/RUNBOOK.md section 4).
    pub loss_window_ms: u64,
    /// Final `arena_rotation_pending_seconds` above this fails (two rotation periods).
    pub rotation_pending_max_s: f64,
    /// Final `arena_store_journal_age_ms` above this fails (the shedding threshold).
    pub journal_age_max_ms: f64,
    /// Users whose stored rating rows are compared with the recomputation.
    pub rating_sample: usize,
    /// The database held nothing but this run's games after `feed_baseline`: the feed after it
    /// must start at the next `seq` and hold only our games.
    pub fresh_db: bool,
    /// The last `seq` of the feed before the run (an attached server that was played on before).
    pub feed_baseline: u64,
}

impl Default for Opts {
    fn default() -> Self {
        Self {
            loss_window_ms: 25,
            rotation_pending_max_s: 40.0,
            journal_age_max_ms: 250.0,
            rating_sample: 200,
            fresh_db: true,
            feed_baseline: 0,
        }
    }
}

/// What the global checks need of one archived game.
#[derive(Clone, Debug)]
pub struct Summary {
    pub id: String,
    pub seq: u64,
    pub w: u64,
    pub b: u64,
    pub perf: u8,
    pub rated: bool,
    pub st: String,
    pub res: String,
    pub end_ms: u64,
    pub rating: RatingState,
    pub end_observed: bool,
    pub live_at_kill: bool,
}

/// A ledger game the archive does not have.
#[derive(Clone, Debug)]
pub struct Missing {
    pub id: String,
    pub end_observed: bool,
    pub live_at_kill: bool,
}

/// What the server reports at the end of the run.
#[derive(Clone, Debug, Default)]
pub struct ServerFacts {
    pub feed: Vec<FeedItem>,
    pub live_games: u64,
    pub ratings: BTreeMap<(u64, u8), Option<RatingRow>>,
    pub metrics: Metrics,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct VerifyReport {
    pub ok: bool,
    pub games_checked: u64,
    pub archived: u64,
    pub live_games: u64,
    pub created: u64,
    pub violation_total: u64,
    pub by_check: BTreeMap<String, u64>,
    pub by_kind: BTreeMap<String, u64>,
    /// The first violations in full (at most 500).
    pub violations: Vec<Violation>,
    /// Games live at a kill, by the status they ended with (`unfinished` when none).
    pub live_at_kill_outcomes: BTreeMap<String, u64>,
    pub games_without_observed_end: u64,
    pub rating_rows_compared: u64,
    /// Archived games by end status.
    pub by_status: BTreeMap<String, u64>,
}

/// `t + 40 * i` seconds picks the rating category (`docs/PROTOCOL.md` section 7).
pub fn perf_of(initial_s: u32, inc_s: u32) -> u8 {
    match u64::from(initial_s) + 40 * u64::from(inc_s) {
        0..=29 => 1,
        30..=179 => 2,
        180..=479 => 3,
        480..=1499 => 4,
        _ => 5,
    }
}

fn is_decisive_status(st: &str) -> bool {
    matches!(st, "mate" | "resign" | "timeout" | "abandon")
}

fn is_draw_status(st: &str) -> bool {
    matches!(
        st,
        "stalemate" | "draw" | "repetition" | "fifty" | "insufficient"
    )
}

fn live_at_kill(rec: &GameRec, kills: &[Kill]) -> bool {
    kills.iter().enumerate().any(|(i, kill)| {
        rec.created_ms <= kill.bound_ms()
            && rec.end.as_ref().is_none_or(|end| end.epoch as usize > i)
    })
}

/// Replays UCI moves as a standard-chess game; the first illegal or late move is the error.
pub fn replay(moves: &[String]) -> Result<Game, String> {
    let mut game = Game::new();
    for (index, uci) in moves.iter().enumerate() {
        let packed =
            parse_uci(game.position(), uci).map_err(|e| format!("move {index} {uci}: {e}"))?;
        let by = game.turn();
        game.apply(Cmd::Move { by, packed })
            .map_err(|e| format!("move {index} {uci}: {e}"))?;
    }
    Ok(game)
}

fn seed_rating() -> Rating {
    Rating {
        mu_display: DEFAULT_RATING.clamp(RATING_FLOOR, RATING_MAX),
        ..Rating::initial()
    }
}

pub struct Verifier {
    opts: Opts,
    kills: Vec<Kill>,
    known: HashSet<String>,
    summaries: Vec<Summary>,
    missing: Vec<Missing>,
    violations: Vec<Violation>,
    violation_total: u64,
    by_check: BTreeMap<String, u64>,
    by_kind: BTreeMap<String, u64>,
    games_checked: u64,
}

impl Verifier {
    pub fn new(opts: Opts, kills: Vec<Kill>) -> Self {
        Self {
            opts,
            kills,
            known: HashSet::new(),
            summaries: Vec::new(),
            missing: Vec::new(),
            violations: Vec::new(),
            violation_total: 0,
            by_check: BTreeMap::new(),
            by_kind: BTreeMap::new(),
            games_checked: 0,
        }
    }

    /// Kills recorded after the verifier was created (the crash scenario kills during a run).
    pub fn set_kills(&mut self, kills: Vec<Kill>) {
        self.kills = kills;
    }

    fn push(&mut self, violation: Violation) {
        self.violation_total += 1;
        *self
            .by_check
            .entry(violation.check.to_string())
            .or_insert(0) += 1;
        *self.by_kind.entry(violation.kind.clone()).or_insert(0) += 1;
        if self.violations.len() < KEEP_VIOLATIONS {
            self.violations.push(violation);
        }
    }

    /// Records a violation found outside the per-game checks.
    pub fn note(&mut self, violation: Violation) {
        self.push(violation);
    }

    pub fn known(&self, id: &str) -> bool {
        self.known.contains(id)
    }

    /// Checks one ledger game against its archived row (`None`: the archive has no such game).
    pub fn add(&mut self, rec: &GameRec, arch: Option<&Archived>) {
        self.games_checked += 1;
        self.known.insert(rec.id.clone());
        let live = live_at_kill(rec, &self.kills);
        let Some(arch) = arch else {
            if rec.end.is_some() {
                let end = rec.end.as_ref().map(|e| e.st.clone()).unwrap_or_default();
                self.push(Violation::new(
                    'a',
                    "not-archived",
                    Some(&rec.id),
                    format!("the game ended ({end}) but the archive has no such game"),
                ));
            }
            self.missing.push(Missing {
                id: rec.id.clone(),
                end_observed: rec.end.is_some(),
                live_at_kill: live,
            });
            return;
        };
        for violation in check_game(rec, arch, &self.kills, &self.opts) {
            self.push(violation);
        }
        self.summaries.push(Summary {
            id: arch.id.clone(),
            seq: arch.seq,
            w: arch.w,
            b: arch.b,
            perf: arch.perf,
            rated: arch.rated,
            st: arch.st.clone(),
            res: arch.res.clone(),
            end_ms: arch.end_ms,
            rating: arch.rating,
            end_observed: rec.end.is_some(),
            live_at_kill: live,
        });
    }

    /// The `(user, perf)` rows to fetch for the rating comparison: an even spread over the users
    /// that played a rated game.
    pub fn rating_sample(&self) -> Vec<(u64, u8)> {
        let mut keys: Vec<(u64, u8)> = self
            .summaries
            .iter()
            .filter(|s| s.rated && s.res != "*")
            .flat_map(|s| [(s.w, s.perf), (s.b, s.perf)])
            .collect::<std::collections::BTreeSet<_>>()
            .into_iter()
            .collect();
        let want = self.opts.rating_sample;
        if keys.len() > want && want > 0 {
            let stride = keys.len() as f64 / want as f64;
            keys = (0..want)
                .map(|i| keys[(i as f64 * stride) as usize])
                .collect();
        }
        keys
    }

    /// The checks over all games, then the report. `online` are the ledger's own violations.
    pub fn finish(
        mut self,
        server: &ServerFacts,
        online: (&[Violation], u64),
        created: u64,
    ) -> VerifyReport {
        for violation in online.0 {
            self.push(violation.clone());
        }
        // Violations the ledger counted but did not keep still fail the run.
        let kept = online.0.len() as u64;
        self.violation_total += online.1.saturating_sub(kept);
        self.check_feed(server);
        self.check_ratings(server);
        self.check_accounting(server, created);
        self.check_crash(server);
        self.check_metrics(server);

        let mut outcomes = BTreeMap::new();
        for s in self.summaries.iter().filter(|s| s.live_at_kill) {
            *outcomes.entry(s.st.clone()).or_insert(0) += 1;
        }
        for _ in self.missing.iter().filter(|m| m.live_at_kill) {
            *outcomes.entry("unfinished".to_owned()).or_insert(0) += 1;
        }
        let mut by_status = BTreeMap::new();
        for s in &self.summaries {
            *by_status.entry(s.st.clone()).or_insert(0) += 1;
        }
        let without_end = self.summaries.iter().filter(|s| !s.end_observed).count()
            + self.missing.iter().filter(|m| !m.end_observed).count();
        VerifyReport {
            ok: self.violation_total == 0,
            games_checked: self.games_checked,
            archived: server.feed.len() as u64,
            live_games: server.live_games,
            created,
            violation_total: self.violation_total,
            by_check: self.by_check,
            by_kind: self.by_kind,
            violations: self.violations,
            live_at_kill_outcomes: outcomes,
            games_without_observed_end: without_end as u64,
            rating_rows_compared: server.ratings.values().flatten().count() as u64,
            by_status,
        }
    }

    fn check_feed(&mut self, server: &ServerFacts) {
        let mut seen = HashSet::new();
        let mut by_id: HashMap<&str, u64> = HashMap::new();
        let mut previous: Option<u64> = None;
        let mut found = Vec::new();
        for item in &server.feed {
            if !seen.insert(item.id.as_str()) {
                found.push(Violation::new(
                    'a',
                    "feed-duplicate",
                    Some(&item.id),
                    format!("the game appears again at seq {}", item.seq),
                ));
            }
            match previous {
                Some(prev) if item.seq != prev + 1 => found.push(Violation::new(
                    'a',
                    "feed-gap",
                    Some(&item.id),
                    format!("seq {} follows seq {prev}", item.seq),
                )),
                None if self.opts.fresh_db && item.seq != self.opts.feed_baseline + 1 => {
                    found.push(Violation::new(
                        'a',
                        "feed-gap",
                        Some(&item.id),
                        format!(
                            "the feed starts at seq {} after seq {}",
                            item.seq, self.opts.feed_baseline
                        ),
                    ));
                }
                _ => {}
            }
            previous = Some(item.seq);
            by_id.insert(item.id.as_str(), item.seq);
            if self.opts.fresh_db && !self.known.contains(&item.id) {
                found.push(Violation::new(
                    'a',
                    "unknown-game",
                    Some(&item.id),
                    "archived but never seen by any bot",
                ));
            }
        }
        for s in &self.summaries {
            match by_id.get(s.id.as_str()) {
                None => found.push(Violation::new(
                    'a',
                    "feed-missing",
                    Some(&s.id),
                    format!("archived at seq {} but absent from the feed", s.seq),
                )),
                Some(seq) if *seq != s.seq => found.push(Violation::new(
                    'a',
                    "seq-mismatch",
                    Some(&s.id),
                    format!("the game says seq {}, the feed says {seq}", s.seq),
                )),
                _ => {}
            }
        }
        for violation in found {
            self.push(violation);
        }
    }

    fn check_ratings(&mut self, server: &ServerFacts) {
        let mut order: Vec<&Summary> = self.summaries.iter().collect();
        order.sort_by_key(|s| s.seq);
        let mut stored: HashMap<(u64, u8), Rating> = HashMap::new();
        let mut found = Vec::new();
        for s in order {
            if !s.rated || s.res == "*" || s.w == s.b {
                continue;
            }
            let RatingState::Applied { w: got_w, b: got_b } = s.rating else {
                continue;
            };
            let score = match s.res.as_str() {
                "1-0" => Score::Win,
                "0-1" => Score::Loss,
                _ => Score::Draw,
            };
            let white = *stored.entry((s.w, s.perf)).or_insert_with(seed_rating);
            let black = *stored.entry((s.b, s.perf)).or_insert_with(seed_rating);
            let (uw, ub) = match update_pair(&white, &black, score, s.end_ms) {
                Ok(pair) => pair,
                Err(error) => {
                    found.push(Violation::new(
                        'e',
                        "recompute-failed",
                        Some(&s.id),
                        error.to_string(),
                    ));
                    continue;
                }
            };
            for (who, user, got, want) in [("white", s.w, got_w, uw), ("black", s.b, got_b, ub)] {
                let expected = (want.change.before, want.change.rd_before, want.change.delta);
                if (got.before, got.rd, got.delta) != expected {
                    found.push(
                        Violation::new(
                            'e',
                            "rating-change",
                            Some(&s.id),
                            format!(
                                "{who}: archive says before {} rd {} delta {}, recomputation says \
                                 before {} rd {} delta {}",
                                got.before, got.rd, got.delta, expected.0, expected.1, expected.2
                            ),
                        )
                        .user(user),
                    );
                }
            }
            stored.insert((s.w, s.perf), uw.new);
            stored.insert((s.b, s.perf), ub.new);
        }
        for ((user, perf), row) in &server.ratings {
            let expected = stored.get(&(*user, *perf));
            match (row, expected) {
                (Some(row), Some(want)) => {
                    let wanted = (want.display(), want.rd_display(), want.nb);
                    if (row.rating, row.rd, row.games) != wanted {
                        found.push(
                            Violation::new(
                                'e',
                                "rating-row",
                                None,
                                format!(
                                    "perf {perf}: stored rating {} rd {} games {}, recomputed {} rd {} games {}",
                                    row.rating, row.rd, row.games, wanted.0, wanted.1, wanted.2
                                ),
                            )
                            .user(*user),
                        );
                    }
                }
                (None, Some(_)) => found.push(
                    Violation::new(
                        'e',
                        "rating-row-missing",
                        None,
                        format!("perf {perf}: no stored row"),
                    )
                    .user(*user),
                ),
                (Some(row), None) => found.push(
                    Violation::new(
                        'e',
                        "rating-row-unexpected",
                        None,
                        format!(
                            "perf {perf}: stored games {} but no rated game in the ledger",
                            row.games
                        ),
                    )
                    .user(*user),
                ),
                (None, None) => {}
            }
        }
        for violation in found {
            self.push(violation);
        }
    }

    fn check_accounting(&mut self, server: &ServerFacts, created: u64) {
        let archived = server.feed.len() as u64;
        if created != archived + server.live_games {
            self.push(Violation::new(
                'f',
                "count-mismatch",
                None,
                format!(
                    "the bots saw {created} games created; the server holds {archived} archived \
                     and {} live",
                    server.live_games
                ),
            ));
        }
        if server.live_games == 0 {
            let vanished: Vec<Violation> = self
                .missing
                .iter()
                .filter(|m| !m.live_at_kill && !m.end_observed)
                .map(|m| {
                    Violation::new(
                        'f',
                        "vanished",
                        Some(&m.id),
                        "neither archived nor live on the server",
                    )
                })
                .collect();
            for violation in vanished {
                self.push(violation);
            }
        }
    }

    fn check_crash(&mut self, server: &ServerFacts) {
        if self.kills.is_empty() {
            return;
        }
        if server.live_games == 0 {
            let lost: Vec<Violation> = self
                .missing
                .iter()
                .filter(|m| m.live_at_kill)
                .map(|m| {
                    Violation::new(
                        'g',
                        "lost-after-crash",
                        Some(&m.id),
                        "live at the kill and neither finished, aborted nor live now",
                    )
                })
                .collect();
            for violation in lost {
                self.push(violation);
            }
        }
        match server.metrics.sum("arena_game_recover_aborted_total") {
            Some(n) if n > 0.0 => self.push(Violation::new(
                'g',
                "recover-aborted",
                None,
                format!("{n} games could not be rebuilt from the journal and were aborted"),
            )),
            _ => {}
        }
    }

    fn check_metrics(&mut self, server: &ServerFacts) {
        let m = &server.metrics;
        if m.0.is_empty() {
            self.push(Violation::new(
                'h',
                "metrics-missing",
                None,
                "/metrics returned no series",
            ));
            return;
        }
        let zero = [
            "arena_store_quarantined_total",
            "arena_store_quarantined_games_total",
            "arena_game_panics_total",
            "arena_conn_task_panics_total",
            "arena_store_rating_failures_total",
            "arena_store_down",
        ];
        for name in zero {
            if let Some(n) = m.sum(name)
                && n != 0.0
            {
                self.push(Violation::new(
                    'h',
                    name,
                    None,
                    format!("{name} is {n}, expected 0"),
                ));
            }
        }
        if let Some(age) = m.sum("arena_store_journal_age_ms")
            && age > self.opts.journal_age_max_ms
        {
            self.push(Violation::new(
                'h',
                "journal-age",
                None,
                format!(
                    "journal_age is {age} ms at the end, limit {}",
                    self.opts.journal_age_max_ms
                ),
            ));
        }
        if let Some(pending) = m.sum("arena_rotation_pending_seconds")
            && pending > self.opts.rotation_pending_max_s
        {
            self.push(Violation::new(
                'h',
                "rotation-pending",
                None,
                format!(
                    "rotation has been pending for {pending} s, limit {}",
                    self.opts.rotation_pending_max_s
                ),
            ));
        }
    }
}

/// Checks `a` and `b` of one game.
pub fn check_game(rec: &GameRec, arch: &Archived, kills: &[Kill], opts: &Opts) -> Vec<Violation> {
    let id = rec.id.as_str();
    let mut found = Vec::new();
    let mut bad = |check: char, kind: &str, detail: String| {
        found.push(Violation::new(check, kind, Some(id), detail));
    };

    // a: identity, result, rating state.
    if let (Some(w), Some(b)) = (rec.white, rec.black)
        && (arch.w, arch.b) != (w, b)
    {
        bad(
            'a',
            "players",
            format!(
                "archive has {} v {}, the bots had {w} v {b}",
                arch.w, arch.b
            ),
        );
    }
    if let (Some(init), Some(inc)) = (rec.init_cs, rec.inc_cs)
        && (arch.init_cs, arch.inc_cs) != (init, inc)
    {
        bad(
            'a',
            "time-control",
            format!(
                "archive has {}+{} cs, the bots saw {init}+{inc}",
                arch.init_cs, arch.inc_cs
            ),
        );
    }
    if let Some(rated) = rec.rated
        && rated != arch.rated
    {
        bad(
            'a',
            "rated-flag",
            format!("archive rated={}, the bots saw {rated}", arch.rated),
        );
    }
    if arch.perf != perf_of(arch.init_cs / 100, arch.inc_cs / 100) {
        bad(
            'a',
            "perf",
            format!("perf {} for {}+{} cs", arch.perf, arch.init_cs, arch.inc_cs),
        );
    }
    if let Some(end) = &rec.end
        && (end.st != arch.st || end.res != arch.res)
    {
        bad(
            'a',
            "result-mismatch",
            format!(
                "the bots saw {} {}, the archive says {} {}",
                end.st, end.res, arch.st, arch.res
            ),
        );
    }
    let class_ok = if is_decisive_status(&arch.st) {
        arch.res == "1-0" || arch.res == "0-1"
    } else if is_draw_status(&arch.st) {
        arch.res == "1/2-1/2"
    } else if matches!(arch.st.as_str(), "aborted" | "noStart") {
        arch.res == "*"
    } else {
        arch.res != "*"
    };
    if !class_ok {
        bad(
            'a',
            "status-result",
            format!("{} cannot end {}", arch.st, arch.res),
        );
    }
    match (&arch.rating, arch.rated && arch.res != "*") {
        (RatingState::Applied { .. }, true) | (RatingState::Unrated, false) => {}
        (RatingState::Failed, _) => {
            bad('e', "rating-failed", "the rating update was refused".into())
        }
        (state, expected) => bad(
            'e',
            "rating-state",
            format!(
                "state {state:?} for a game that should be {}",
                if expected { "rated" } else { "unrated" }
            ),
        ),
    }
    if arch.st == "resign" {
        let resigner = rec
            .actions
            .iter()
            .find(|a| a.kind == "resign")
            .map(|a| a.side);
        match resigner {
            None => bad(
                'a',
                "end-not-requested",
                "archived as resign but no bot sent resign".into(),
            ),
            Some(side) => {
                let want = if side == Side::White { "0-1" } else { "1-0" };
                if arch.res != want {
                    bad(
                        'a',
                        "resign-winner",
                        format!("{side:?} resigned, result {}", arch.res),
                    );
                }
            }
        }
    }
    if arch.st == "draw" && !rec.actions.iter().any(|a| a.kind == "draw-offer") {
        bad(
            'a',
            "end-not-requested",
            "archived as agreed draw but no bot offered one".into(),
        );
    }

    // b: moves.
    if arch.plies as usize != arch.moves.len() || arch.clk.len() != arch.moves.len() {
        bad(
            'b',
            "lengths",
            format!(
                "plies {}, moves {}, clocks {}",
                arch.plies,
                arch.moves.len(),
                arch.clk.len()
            ),
        );
    }
    match replay(&arch.moves) {
        Err(error) => bad('b', "illegal-game", error),
        Ok(game) => match game.status() {
            Status::Ended(reason) => {
                if reason.as_str() != arch.st || game.result().as_str() != arch.res {
                    bad(
                        'b',
                        "replay-result",
                        format!(
                            "the moves end the game as {} {}, the archive says {} {}",
                            reason.as_str(),
                            game.result().as_str(),
                            arch.st,
                            arch.res
                        ),
                    );
                }
            }
            Status::Started => {
                if matches!(arch.st.as_str(), "mate" | "stalemate") {
                    bad(
                        'b',
                        "replay-result",
                        format!("archived as {} but the moves do not end the game", arch.st),
                    );
                }
            }
        },
    }
    if let Some(end) = rec.end.as_ref().filter(|end| !end.arch) {
        let archived = arch.moves.join(" ");
        if end.moves != archived {
            bad(
                'b',
                "moves-differ",
                format!(
                    "the bots saw [{}] at the end, the archive has [{archived}]",
                    end.moves
                ),
            );
        }
    }
    for ack in &rec.acks {
        let ambiguous = kills.get(ack.epoch as usize).is_some_and(|kill| {
            let window = if kill.graceful {
                0
            } else {
                opts.loss_window_ms
            };
            ack.first_ms + window > kill.bound_ms()
        });
        if !rec
            .sent
            .iter()
            .any(|s| s.ply == ack.ply && s.uci == ack.uci)
        {
            bad(
                'b',
                "ack-not-sent",
                format!(
                    "ply {} was announced as {} but no bot sent it",
                    ack.ply, ack.uci
                ),
            );
        }
        if ambiguous {
            continue;
        }
        match arch.moves.get(ack.ply as usize) {
            None => bad(
                'b',
                "acked-move-lost",
                format!(
                    "ply {} ({}) was acked in run {} but the game has {} moves",
                    ack.ply,
                    ack.uci,
                    ack.epoch,
                    arch.moves.len()
                ),
            ),
            Some(have) if *have != ack.uci => bad(
                'b',
                "acked-move-differs",
                format!(
                    "ply {} was acked as {} in run {}, the archive has {have}",
                    ack.ply, ack.uci, ack.epoch
                ),
            ),
            Some(_) => {
                if let (Some(clk), Some(stored)) = (ack.clk, arch.clk.get(ack.ply as usize)) {
                    let mover = Side::of_ply(ack.ply as usize);
                    if clk.get(mover) != i64::from(*stored) {
                        bad(
                            'b',
                            "clock-mismatch",
                            format!(
                                "ply {}: the move frame said {} cs, the archive {stored}",
                                ack.ply,
                                clk.get(mover)
                            ),
                        );
                    }
                }
            }
        }
    }
    found
}
