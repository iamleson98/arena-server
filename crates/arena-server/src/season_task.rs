//! The season ladders (D-56): one task per `[[season]]` folds archived games into an
//! [`arena_core::season::SeasonState`] and publishes a [`SeasonSnapshot`] that the public API
//! (`/pub/v1/seasons/...`) and the admin API (`/api/v1/seasons/{id}/standings`) serve without a
//! store read.
//!
//! * **Boot replay, then tail.** The task reads `Reader::season_cursor(start_ms)` once, then
//!   `Reader::season_rows` in pages of `MAX_SEASON_PAGE` until a short page (caught up), then
//!   tails every [`TAIL_EVERY`]. The same fold serves both, so a restart rebuilds exactly what
//!   the live tail had. Until the first catch-up there is no snapshot: the endpoints answer
//!   `503 warming`.
//! * **Final.** Once `now >= end_ms + FINAL_AFTER_MS`, no ended game with `end_ms < end_ms` of
//!   the season waits to be archived ([`ArchiveBacklog`], read before the catch-up) and the fold
//!   has caught up with the newest archived game, the snapshot is marked final. The task then
//!   tails every [`FINAL_TAIL_EVERY`]: a row inside the window that still shows up (it cannot,
//!   unless a game was archived very late) is counted in `arena_season_late_rows_total`,
//!   logged once per round and folded in, and the final standings are rebuilt, so they change
//!   visibly rather than silently.
//! * **Reads** go through a gate of [`SEASON_READERS`] permits shared by every season and
//!   separate from the public API's (`pub.read_concurrency`, see `config`), one query per
//!   permit, so a replay never holds a reader connection for long and never delays a request.
//! * **Bounded memory.** The fold bounds itself per player (`arena_core::season`); the names of
//!   at most [`NAME_CAP`] players are kept, refreshed every [`NAME_TTL`]; rows are pre-rendered
//!   for the first [`MAX_STANDINGS`] of each list only.
//! * **Amendments (D-62).** SIGHUP hands the configured seasons to [`Seasons::reload`]. A season
//!   whose `exclude` or `void` changed (and nothing else) gets the new rules and its task folds
//!   it again from the boot cursor with them; the previous snapshot is served until the new
//!   fold has caught up, then replaced (a new `updated_ms` and `revision`, the count of
//!   amendments). A change of any other field, an added or a removed season is refused and
//!   logged: it needs a restart. So is an amendment of a season whose standings are already
//!   final, unless its block sets `amend_final = true` (a deliberate, announced correction).

use std::collections::{BTreeMap, HashMap};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;

use arc_swap::ArcSwapOption;
use arena_core::season::{Applied, Entry, Missing, SeasonRules, SeasonState, Skip, Standings};
use arena_store::{MAX_SEASON_PAGE, StoreError};
use bytes::{BufMut, Bytes, BytesMut};
use serde::Serialize;
use tokio::sync::{Notify, watch};
use tokio::time::sleep;

use crate::conn::unix_ms;
use crate::driver::ArchiveBacklog;
use crate::lobby::Perf;
use crate::metrics;
use crate::public::{PubStore, StoreGate, encode};

/// How often a caught-up fold looks for newly archived games.
pub const TAIL_EVERY: Duration = Duration::from_secs(5);
/// How often a final fold still looks for late rows of its window.
pub const FINAL_TAIL_EVERY: Duration = Duration::from_secs(600);
/// Reader connections of the season folds together, out of `store.readers` (`config`).
pub const SEASON_READERS: usize = 1;
/// A season is final no sooner than this long after its end, once the fold has caught up and no
/// game of the window waits to be archived.
pub const FINAL_AFTER_MS: u64 = 60_000;
/// Largest `limit` of the public standings; rows are rendered for this many of each list.
pub const MAX_STANDINGS: usize = 500;
/// `limit` of the public standings when the query has none.
pub const DEFAULT_STANDINGS: usize = 100;
/// Most player names a fold keeps; beyond it a player is shown by id.
pub const NAME_CAP: usize = 100_000;
/// Names are read again after this long, so a renamed player shows the new name.
const NAME_TTL_MS: u64 = 3_600_000;
/// A snapshot is rebuilt at least this often even when no game counted (activity decays).
const REBUILD_EVERY_MS: u64 = 60_000;
/// Users per name query (each under its own permit).
const NAME_BATCH: usize = 500;

/// One configured season: its rules and its latest snapshot (`None` while warming).
pub struct SeasonBoard {
    id: String,
    /// The rules in force: the configured ones with the latest accepted amendment.
    rules: Mutex<Arc<SeasonRules>>,
    /// Bumped by every accepted amendment; the task folds again when it changes.
    generation: AtomicU64,
    /// Wakes the task for a replay without waiting for its tail interval.
    amended: Notify,
    snapshot: ArcSwapOption<SeasonSnapshot>,
}

/// One configured season as SIGHUP hands it over (`Config::season_reload`).
#[derive(Debug, Clone)]
pub struct ConfiguredSeason {
    pub rules: SeasonRules,
    /// Amendments may change final standings (`amend_final` of the block).
    pub amend_final: bool,
}

/// What [`Seasons::reload`] did with one season.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Reload {
    /// Same rules: nothing to do.
    Unchanged,
    /// `exclude` or `void` changed: the season is folded again with them.
    Replay,
    /// These frozen fields changed: nothing is applied until a restart.
    Refused(Vec<&'static str>),
    /// The standings are final and the block does not set `amend_final`: nothing is applied.
    RefusedFinal,
    /// In the configuration but not running: needs a restart.
    Added,
    /// Running but no longer in the configuration: keeps running until a restart.
    Removed,
}

impl SeasonBoard {
    pub fn new(rules: SeasonRules) -> Self {
        Self {
            id: rules.id.clone(),
            rules: Mutex::new(Arc::new(rules)),
            generation: AtomicU64::new(0),
            amended: Notify::new(),
            snapshot: ArcSwapOption::empty(),
        }
    }

    pub fn id(&self) -> &str {
        &self.id
    }

    /// The rules in force.
    pub fn rules(&self) -> Arc<SeasonRules> {
        Arc::clone(&self.rules.lock().unwrap_or_else(PoisonError::into_inner))
    }

    /// Takes `rules` if they differ from the rules in force in `exclude` or `void` only, and
    /// has the task fold the season again with them. Final standings are only amended with
    /// `amend_final` (a fold turning final right after this check is amended all the same,
    /// and turns final again once caught up).
    pub fn amend(&self, rules: SeasonRules, amend_final: bool) -> Reload {
        let mut current = self.rules.lock().unwrap_or_else(PoisonError::into_inner);
        let frozen = current.frozen_changes(&rules);
        if !frozen.is_empty() {
            return Reload::Refused(frozen);
        }
        if **current == rules {
            return Reload::Unchanged;
        }
        if !amend_final && self.snapshot().is_some_and(|s| s.is_final) {
            return Reload::RefusedFinal;
        }
        *current = Arc::new(rules);
        self.generation.fetch_add(1, Ordering::AcqRel);
        drop(current);
        self.amended.notify_one();
        Reload::Replay
    }

    /// Accepted amendments so far: the `revision` the standings will reach.
    pub fn generation(&self) -> u64 {
        self.generation.load(Ordering::Acquire)
    }

    /// The latest snapshot; `None` until the fold first caught up.
    pub fn snapshot(&self) -> Option<Arc<SeasonSnapshot>> {
        self.snapshot.load_full()
    }

    fn publish(&self, snapshot: SeasonSnapshot) {
        self.snapshot.store(Some(Arc::new(snapshot)));
    }
}

/// Every configured season, in configuration order.
#[derive(Default)]
pub struct Seasons {
    boards: Vec<Arc<SeasonBoard>>,
}

impl Seasons {
    pub fn new(rules: Vec<SeasonRules>) -> Self {
        Self {
            boards: rules
                .into_iter()
                .map(|r| Arc::new(SeasonBoard::new(r)))
                .collect(),
        }
    }

    pub fn boards(&self) -> &[Arc<SeasonBoard>] {
        &self.boards
    }

    /// The season with this id (ids are unique, `Config::validate`).
    pub fn get(&self, id: &str) -> Option<&Arc<SeasonBoard>> {
        self.boards.iter().find(|b| b.id == id)
    }

    /// SIGHUP: applies the amendable rules of the configured seasons ([`SeasonBoard::amend`])
    /// and logs what it did with each. Every season is handled on its own: a refused one
    /// leaves the others' amendments in force.
    pub fn reload(&self, seasons: Vec<ConfiguredSeason>) -> Vec<(String, Reload)> {
        let mut report = Vec::new();
        for board in &self.boards {
            if !seasons.iter().any(|s| s.rules.id == board.id) {
                report.push((board.id.clone(), Reload::Removed));
            }
        }
        for season in seasons {
            let id = season.rules.id.clone();
            let outcome = match self.get(&id) {
                Some(board) => board.amend(season.rules, season.amend_final),
                None => Reload::Added,
            };
            report.push((id, outcome));
        }
        for (season, outcome) in &report {
            match outcome {
                Reload::Unchanged => {}
                Reload::Replay => tracing::warn!(
                    %season,
                    "season exclusions or void windows changed; folding the season again"
                ),
                Reload::RefusedFinal => tracing::warn!(
                    %season,
                    "the season's standings are final; set amend_final = true in its block to \
                     amend them, nothing was applied"
                ),
                Reload::Refused(fields) => tracing::warn!(
                    %season,
                    ?fields,
                    "season rules are frozen while running; this change needs a restart and \
                     nothing of it was applied"
                ),
                Reload::Added => tracing::warn!(
                    %season,
                    "a season was added to the configuration; it starts with the next restart"
                ),
                Reload::Removed => tracing::warn!(
                    %season,
                    "a season was removed from the configuration; it runs until the next restart"
                ),
            }
        }
        report
    }
}

/// Where a player stands in a snapshot.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Place {
    /// Index into `standings.eligible` (the rank is this plus one).
    Ranked(usize),
    /// Index into `standings.ineligible`.
    Pending(usize),
}

/// The season table at one instant, with its pre-rendered public rows.
pub struct SeasonSnapshot {
    pub updated_ms: u64,
    pub is_final: bool,
    /// The amendments the standings were folded with (`SeasonBoard::generation` then).
    pub revision: u64,
    /// The rules the standings were folded with.
    pub rules: Arc<SeasonRules>,
    pub standings: Standings,
    /// Rows skipped per reason, every reason of `Skip::COUNTED` (zeros included).
    pub skipped: Vec<(Skip, u64)>,
    names: HashMap<u64, Arc<str>>,
    places: HashMap<u64, Place>,
    /// The public standings up to `"eligible":[`.
    head: Bytes,
    eligible_rows: Vec<Bytes>,
    progress_rows: Vec<Bytes>,
}

#[derive(Serialize)]
struct SeasonJson<'a> {
    id: &'a str,
    name: &'a str,
    perf: &'static str,
    start_ms: u64,
    end_ms: u64,
}

#[derive(Serialize)]
struct RulesJson<'a> {
    min_games: u32,
    min_opponents: u32,
    max_rd: u16,
    active_days: u32,
    pair_day_cap: u32,
    min_plies: u32,
    /// Weekly windows of local time; empty: any time.
    sessions: Vec<String>,
    /// `"5+3"`; `null`: any clock of the perf.
    time_control: Option<String>,
    /// How many players are disqualified (their ids are not published).
    excluded: usize,
    /// Spans whose games never count.
    void: Vec<VoidJson<'a>>,
}

#[derive(Serialize)]
struct VoidJson<'a> {
    from_ms: u64,
    to_ms: u64,
    reason: &'a str,
}

#[derive(Serialize)]
struct HeadJson<'a> {
    season: SeasonJson<'a>,
    rules: RulesJson<'a>,
    #[serde(rename = "final")]
    is_final: bool,
    updated_ms: u64,
    revision: u64,
}

#[derive(Serialize)]
struct RankedJson<'a> {
    rank: usize,
    u: String,
    name: &'a str,
    r: i16,
    rd: u16,
    games: u32,
    opponents: u32,
}

#[derive(Serialize)]
struct ProgressJson<'a> {
    u: String,
    name: &'a str,
    r: i16,
    rd: u16,
    games: u32,
    opponents: u32,
    /// A counted game within `active_days`.
    active: bool,
}

#[derive(Serialize)]
struct PlayerJson<'a> {
    season: &'a str,
    #[serde(rename = "final")]
    is_final: bool,
    updated_ms: u64,
    /// `null` while the player is not ranked.
    rank: Option<usize>,
    u: String,
    name: &'a str,
    r: i16,
    rd: u16,
    games: u32,
    opponents: u32,
    active: bool,
}

#[derive(Serialize)]
struct SeasonListItem<'a> {
    #[serde(flatten)]
    season: SeasonJson<'a>,
    #[serde(rename = "final")]
    is_final: bool,
}

#[derive(Serialize)]
struct SeasonListJson<'a> {
    seasons: Vec<SeasonListItem<'a>>,
}

fn season_json(rules: &SeasonRules) -> SeasonJson<'_> {
    SeasonJson {
        id: &rules.id,
        name: &rules.name,
        perf: Perf::from_code(rules.perf).map_or("", Perf::name),
        start_ms: rules.start_ms,
        end_ms: rules.end_ms,
    }
}

fn rules_json(rules: &SeasonRules) -> RulesJson<'_> {
    RulesJson {
        min_games: rules.min_games,
        min_opponents: rules.min_opponents,
        max_rd: rules.max_rd,
        active_days: rules.active_days,
        pair_day_cap: rules.pair_day_cap,
        min_plies: rules.min_plies,
        sessions: rules.sessions.iter().map(ToString::to_string).collect(),
        time_control: rules.time_control.map(|c| c.to_string()),
        excluded: rules.exclude.len(),
        void: rules
            .void
            .iter()
            .map(|v| VoidJson {
                from_ms: v.from_ms,
                to_ms: v.to_ms,
                reason: &v.reason,
            })
            .collect(),
    }
}

/// `GET /pub/v1/seasons`: every season with its final flag; `None` if it cannot be encoded.
pub fn render_list(seasons: &Seasons) -> Option<Bytes> {
    let boards: Vec<(Arc<SeasonRules>, bool)> = seasons
        .boards
        .iter()
        .map(|b| (b.rules(), b.snapshot().is_some_and(|s| s.is_final)))
        .collect();
    encode(&SeasonListJson {
        seasons: boards
            .iter()
            .map(|(rules, is_final)| SeasonListItem {
                season: season_json(rules),
                is_final: *is_final,
            })
            .collect(),
    })
}

impl SeasonSnapshot {
    /// Builds the snapshot and renders its public rows. `names` must hold every player that
    /// has one; the others are shown by id.
    pub fn build(
        rules: Arc<SeasonRules>,
        standings: Standings,
        skipped: Vec<(Skip, u64)>,
        names: HashMap<u64, Arc<str>>,
        updated_ms: u64,
        is_final: bool,
        revision: u64,
    ) -> Self {
        let mut places =
            HashMap::with_capacity(standings.eligible.len() + standings.ineligible.len());
        for (i, e) in standings.eligible.iter().enumerate() {
            places.insert(e.user, Place::Ranked(i));
        }
        for (i, p) in standings.ineligible.iter().enumerate() {
            places.insert(p.entry.user, Place::Pending(i));
        }
        let mut snapshot = Self {
            updated_ms,
            is_final,
            revision,
            rules,
            standings,
            skipped,
            names,
            places,
            head: Bytes::new(),
            eligible_rows: Vec::new(),
            progress_rows: Vec::new(),
        };
        snapshot.head = snapshot.render_head();
        snapshot.eligible_rows = snapshot
            .standings
            .eligible
            .iter()
            .take(MAX_STANDINGS)
            .enumerate()
            .filter_map(|(i, e)| {
                let name = snapshot.name(e.user);
                encode(&RankedJson {
                    rank: i + 1,
                    u: e.user.to_string(),
                    name: &name,
                    r: e.rating.display(),
                    rd: e.rating.rd_display(),
                    games: e.games,
                    opponents: e.opponents,
                })
            })
            .collect();
        snapshot.progress_rows = snapshot
            .standings
            .ineligible
            .iter()
            .take(MAX_STANDINGS)
            .filter_map(|p| {
                let e = &p.entry;
                let name = snapshot.name(e.user);
                encode(&ProgressJson {
                    u: e.user.to_string(),
                    name: &name,
                    r: e.rating.display(),
                    rd: e.rating.rd_display(),
                    games: e.games,
                    opponents: e.opponents,
                    active: !p.missing.inactive,
                })
            })
            .collect();
        snapshot
    }

    fn render_head(&self) -> Bytes {
        let head = HeadJson {
            season: season_json(&self.rules),
            rules: rules_json(&self.rules),
            is_final: self.is_final,
            updated_ms: self.updated_ms,
            revision: self.revision,
        };
        let Ok(mut text) = serde_json::to_vec(&head) else {
            return Bytes::new();
        };
        // An object always ends with `}`: reopen it for the two lists.
        text.pop();
        text.extend_from_slice(b",\"eligible\":[");
        Bytes::from(text)
    }

    /// A player's display name, or the user id when none is stored.
    pub fn name(&self, user: u64) -> Arc<str> {
        self.names
            .get(&user)
            .cloned()
            .unwrap_or_else(|| Arc::from(user.to_string()))
    }

    pub fn place(&self, user: u64) -> Option<Place> {
        self.places.get(&user).copied()
    }

    /// `GET /pub/v1/seasons/{id}/standings?limit=`: the first `limit` of each list.
    pub fn standings_body(&self, limit: usize) -> Bytes {
        let eligible = &self.eligible_rows[..limit.min(self.eligible_rows.len())];
        let progress = &self.progress_rows[..limit.min(self.progress_rows.len())];
        let size = self.head.len()
            + eligible
                .iter()
                .chain(progress)
                .map(|r| r.len() + 1)
                .sum::<usize>()
            + 32;
        let mut out = BytesMut::with_capacity(size);
        out.put_slice(&self.head);
        join(&mut out, eligible);
        out.put_slice(b"],\"progress\":[");
        join(&mut out, progress);
        out.put_slice(b"]}");
        out.freeze()
    }

    /// `GET /pub/v1/seasons/{id}/players/{user}`: `None` when the user has no counted game.
    pub fn player_body(&self, season: &str, user: u64) -> Option<Bytes> {
        let (rank, entry, active) = match self.place(user)? {
            Place::Ranked(i) => (Some(i + 1), self.standings.eligible.get(i)?, true),
            Place::Pending(i) => {
                let p = self.standings.ineligible.get(i)?;
                (None, &p.entry, !p.missing.inactive)
            }
        };
        let name = self.name(user);
        encode(&PlayerJson {
            season,
            is_final: self.is_final,
            updated_ms: self.updated_ms,
            rank,
            u: user.to_string(),
            name: &name,
            r: entry.rating.display(),
            rd: entry.rating.rd_display(),
            games: entry.games,
            opponents: entry.opponents,
            active,
        })
    }
}

fn join(out: &mut BytesMut, rows: &[Bytes]) {
    for (i, row) in rows.iter().enumerate() {
        if i > 0 {
            out.put_u8(b',');
        }
        out.put_slice(row);
    }
}

/// What one read of the fold found.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Step {
    /// A full page: read again at once.
    More,
    /// A short page: the fold has every archived game.
    CaughtUp,
}

/// Names of the season's players, bounded and refreshed hourly.
struct NameCache {
    names: HashMap<u64, Arc<str>>,
    loaded_ms: u64,
}

/// The fold of one season with its read position and name cache: the task's state, driven by
/// [`Fold::step`] and [`Fold::snapshot`] so tests can run it by hand.
pub struct Fold {
    state: SeasonState,
    /// The rules of `state`, shared with the snapshots.
    rules: Arc<SeasonRules>,
    /// The board's generation these rules are of.
    revision: u64,
    /// `None` until the boot cursor is read.
    after: Option<u64>,
    names: NameCache,
    /// `counted()` and time of the last published snapshot.
    built: Option<(u64, u64)>,
    is_final: bool,
    /// When the season turned final: the instant its standings are computed at from then on.
    final_ms: Option<u64>,
    /// Rows inside the window read after the season turned final, since the last snapshot.
    late: u64,
}

impl Fold {
    pub fn new(rules: Arc<SeasonRules>, revision: u64) -> Self {
        Self {
            state: SeasonState::new(SeasonRules::clone(&rules)),
            rules,
            revision,
            after: None,
            names: NameCache {
                names: HashMap::new(),
                loaded_ms: 0,
            },
            built: None,
            is_final: false,
            final_ms: None,
            late: 0,
        }
    }

    pub fn is_final(&self) -> bool {
        self.is_final
    }

    /// Reads the next page (the boot cursor first) and folds it.
    pub async fn step<S: PubStore>(&mut self, gate: &StoreGate<S>) -> Result<Step, StoreError> {
        let after = match self.after {
            Some(after) => after,
            None => {
                let permit = gate.permit().await?;
                let cursor = gate
                    .season_cursor(&permit, self.state.rules().start_ms)
                    .await?;
                self.after = Some(cursor);
                cursor
            }
        };
        let rows = {
            let permit = gate.permit().await?;
            gate.season_rows(&permit, after, MAX_SEASON_PAGE).await?
        };
        metrics::add(&gate.metrics().season_rows_total, rows.len() as u64);
        let rules = self.state.rules();
        let (start_ms, end_ms) = (rules.start_ms, rules.end_ms);
        let mut late = 0;
        for row in &rows {
            let seen = self.state.apply(row) == Applied::Skipped(Skip::Seen);
            if self.is_final && !seen && row.start_ms >= start_ms && row.end_ms < end_ms {
                late += 1;
            }
        }
        if late > 0 {
            self.late += late;
            metrics::add(&gate.metrics().season_late_rows_total, late);
        }
        if let Some(last) = rows.last() {
            self.after = Some(last.feed_seq);
        }
        Ok(if rows.len() >= MAX_SEASON_PAGE as usize {
            Step::More
        } else {
            Step::CaughtUp
        })
    }

    /// After a catch-up at `now_ms`: the snapshot to publish, if anything changed since the
    /// last one (a counted game, the final flag, late rows, or [`REBUILD_EVERY_MS`] before the
    /// season is final). `archived`: no game of the window waited to be archived when this
    /// catch-up began (see [`ArchiveBacklog`]); without it the season does not turn final.
    /// Reads the names of players it does not know yet.
    pub async fn snapshot<S: PubStore>(
        &mut self,
        gate: &StoreGate<S>,
        now_ms: u64,
        archived: bool,
    ) -> Result<Option<SeasonSnapshot>, StoreError> {
        let rules = self.state.rules();
        let is_final =
            self.is_final || (archived && now_ms >= rules.end_ms.saturating_add(FINAL_AFTER_MS));
        let counted = self.state.counted();
        let fresh = self.built.is_some_and(|(at_counted, at_ms)| {
            at_counted == counted
                && (self.is_final || now_ms.saturating_sub(at_ms) < REBUILD_EVERY_MS)
        });
        if fresh && is_final == self.is_final && self.late == 0 {
            return Ok(None);
        }
        if self.late > 0 {
            tracing::warn!(
                season = %rules.id,
                late = self.late,
                "games of a final season were archived late; its standings are rebuilt"
            );
            self.late = 0;
        }
        let at_ms = self.final_ms.unwrap_or(now_ms);
        let standings = self.state.standings(at_ms);
        self.load_names(gate, &standings, now_ms).await?;
        let names = standings
            .eligible
            .iter()
            .chain(standings.ineligible.iter().map(|p| &p.entry))
            .filter_map(|e| {
                self.names
                    .names
                    .get(&e.user)
                    .map(|n| (e.user, Arc::clone(n)))
            })
            .collect();
        self.built = Some((counted, now_ms));
        self.is_final = is_final;
        if is_final {
            self.final_ms.get_or_insert(at_ms);
        }
        Ok(Some(SeasonSnapshot::build(
            Arc::clone(&self.rules),
            standings,
            self.state.skipped().collect(),
            names,
            now_ms,
            is_final,
            self.revision,
        )))
    }

    async fn load_names<S: PubStore>(
        &mut self,
        gate: &StoreGate<S>,
        standings: &Standings,
        now_ms: u64,
    ) -> Result<(), StoreError> {
        let cache = &mut self.names;
        if now_ms.saturating_sub(cache.loaded_ms) >= NAME_TTL_MS {
            cache.names.clear();
            cache.loaded_ms = now_ms;
        }
        let room = NAME_CAP.saturating_sub(cache.names.len());
        let missing: Vec<u64> = standings
            .eligible
            .iter()
            .chain(standings.ineligible.iter().map(|p| &p.entry))
            .map(|e| e.user)
            .filter(|u| !cache.names.contains_key(u))
            .take(room)
            .collect();
        for batch in missing.chunks(NAME_BATCH) {
            let found = {
                let permit = gate.permit().await?;
                gate.names(&permit, batch).await?
            };
            for &user in batch {
                // A user without a stored name is remembered by id: not asked for again.
                let name = found
                    .get(&user)
                    .map_or_else(|| user.to_string(), Clone::clone);
                cache.names.insert(user, Arc::from(name));
            }
        }
        Ok(())
    }
}

/// The task of one season until `stop`; see the module docs. Store errors are logged and
/// retried at the tail interval; the task never ends by itself (it is a core task, D-34).
pub async fn run<S: PubStore>(
    board: Arc<SeasonBoard>,
    gate: Arc<StoreGate<S>>,
    backlog: Arc<ArchiveBacklog>,
    mut stop: watch::Receiver<bool>,
) {
    let mut generation = board.generation();
    let mut fold = Fold::new(board.rules(), generation);
    loop {
        // An amendment: fold again from the start with the amended rules (D-62). The
        // generation is read before the rules, so rules amended in between are folded twice,
        // never missed.
        let current = board.generation();
        if current != generation {
            generation = current;
            fold = Fold::new(board.rules(), generation);
        }
        let wait = tokio::select! {
            biased;
            _ = stop.wait_for(|s| *s) => return,
            pause = advance(&board, &gate, &backlog, &mut fold) => pause,
        };
        tokio::select! {
            biased;
            _ = stop.wait_for(|s| *s) => return,
            () = board.amended.notified() => {}
            () = sleep(wait) => {}
        }
    }
}

/// One round: a page, and a snapshot once caught up. Returns how long to wait before the next
/// round: [`TAIL_EVERY`], or [`FINAL_TAIL_EVERY`] once the season is final.
async fn advance<S: PubStore>(
    board: &SeasonBoard,
    gate: &StoreGate<S>,
    backlog: &ArchiveBacklog,
    fold: &mut Fold,
) -> Duration {
    // Read before the page: whatever was archived by now is in this catch-up.
    let end_ms = board.rules().end_ms;
    let archived = backlog
        .oldest_end_ms()
        .is_none_or(|oldest| oldest >= end_ms);
    let result = match fold.step(gate).await {
        Ok(Step::More) => return Duration::ZERO,
        Ok(Step::CaughtUp) => fold.snapshot(gate, unix_ms(), archived).await,
        Err(error) => Err(error),
    };
    match result {
        Ok(Some(snapshot)) => board.publish(snapshot),
        Ok(None) => {}
        Err(error) => {
            metrics::inc(&gate.metrics().refresh_failures_total);
            tracing::warn!(%error, season = %board.id(), "season fold read failed; retrying");
        }
    }
    if fold.is_final() {
        FINAL_TAIL_EVERY
    } else {
        TAIL_EVERY
    }
}

/// The admin view of a snapshot (`GET /api/v1/seasons/{id}/standings`): every listed player,
/// the unranked ones with what they miss.
#[derive(Serialize)]
pub struct AdminStandingsJson<'a> {
    season: SeasonJson<'a>,
    rules: RulesJson<'a>,
    #[serde(rename = "final")]
    is_final: bool,
    updated_ms: u64,
    revision: u64,
    /// An accepted amendment is being folded: newer standings (`revision` + 1 or more) follow.
    replaying: bool,
    /// Archived games that did not count, per reason (every reason, zeros included).
    skipped: BTreeMap<&'static str, u64>,
    eligible: Vec<AdminRowJson>,
    ineligible: Vec<AdminRowJson>,
}

#[derive(Serialize)]
struct AdminRowJson {
    #[serde(skip_serializing_if = "Option::is_none")]
    rank: Option<usize>,
    u: String,
    name: String,
    r: i16,
    rd: u16,
    games: u32,
    opponents: u32,
    last_ms: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    missing: Option<Vec<&'static str>>,
}

fn missing_names(m: Missing) -> Vec<&'static str> {
    [
        (m.games, "games"),
        (m.opponents, "opponents"),
        (m.rd, "rd"),
        (m.inactive, "inactive"),
    ]
    .into_iter()
    .filter_map(|(on, name)| on.then_some(name))
    .collect()
}

impl SeasonSnapshot {
    /// The first `limit` of each list, the unranked ones with their missing conditions.
    /// `generation`: the board's ([`SeasonBoard::generation`]); above `revision` while an
    /// amendment is being folded.
    pub fn admin_json(&self, limit: usize, generation: u64) -> AdminStandingsJson<'_> {
        let row = |rank: Option<usize>, e: &Entry, missing: Option<Missing>| AdminRowJson {
            rank,
            u: e.user.to_string(),
            name: self.name(e.user).to_string(),
            r: e.rating.display(),
            rd: e.rating.rd_display(),
            games: e.games,
            opponents: e.opponents,
            last_ms: e.last_ms,
            missing: missing.map(missing_names),
        };
        AdminStandingsJson {
            season: season_json(&self.rules),
            rules: rules_json(&self.rules),
            is_final: self.is_final,
            updated_ms: self.updated_ms,
            revision: self.revision,
            replaying: generation > self.revision,
            skipped: self.skipped.iter().map(|(k, n)| (k.name(), *n)).collect(),
            eligible: self
                .standings
                .eligible
                .iter()
                .take(limit)
                .enumerate()
                .map(|(i, e)| row(Some(i + 1), e, None))
                .collect(),
            ineligible: self
                .standings
                .ineligible
                .iter()
                .take(limit)
                .map(|p| row(None, &p.entry, Some(p.missing)))
                .collect(),
        }
    }
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeSet;

    use arena_core::codec::Outcome;
    use arena_core::season::{Control, SeasonRow, VoidWindow};
    use serde_json::{Value, json};

    use super::*;
    use crate::public::PubMetrics;
    use crate::public::fake::FakeStore;

    const HOUR: u64 = 3_600_000;
    const END: u64 = 1_800_000_000_000;

    fn rules() -> SeasonRules {
        SeasonRules {
            id: "s1".to_owned(),
            name: "Mùa 1".to_owned(),
            perf: Perf::Blitz.code(),
            start_ms: END - 30 * 24 * HOUR,
            end_ms: END,
            min_games: 2,
            min_opponents: 1,
            max_rd: 500,
            active_days: 14,
            pair_day_cap: 10,
            min_plies: 0,
            day_offset_ms: 0,
            sessions: Vec::new(),
            time_control: None,
            exclude: BTreeSet::new(),
            void: Vec::new(),
        }
    }

    fn row(seq: u64, white: u64, black: u64) -> SeasonRow {
        SeasonRow {
            feed_seq: seq,
            game_id: seq,
            white,
            black,
            perf: Perf::Blitz.code(),
            rated: true,
            flags: 0,
            plies: 40,
            initial_cs: 18_000,
            increment_cs: 200,
            start_ms: END - 2 * HOUR + seq,
            end_ms: END - HOUR + seq,
            outcome: Outcome::White,
        }
    }

    fn gate(store: FakeStore) -> StoreGate<FakeStore> {
        StoreGate::new(Arc::new(store), 1, Arc::new(PubMetrics::default()))
    }

    async fn catch_up(fold: &mut Fold, gate: &StoreGate<FakeStore>) {
        while fold.step(gate).await.unwrap() == Step::More {}
    }

    #[tokio::test]
    async fn the_fold_publishes_once_caught_up_and_turns_final_after_the_end() {
        let mut store = FakeStore::open();
        store.names.insert(1, "An".to_owned());
        store
            .rows
            .lock()
            .unwrap()
            .extend([row(1, 1, 2), row(2, 1, 2), row(3, 2, 3)]);
        let gate = gate(store);
        let mut fold = Fold::new(Arc::new(rules()), 0);
        catch_up(&mut fold, &gate).await;
        let during = END - 30_000;
        let snapshot = fold.snapshot(&gate, during, true).await.unwrap().unwrap();
        assert!(!snapshot.is_final);
        assert_eq!(snapshot.standings.eligible.len(), 2, "1 and 2 played twice");
        assert_eq!(snapshot.place(3), Some(Place::Pending(0)));
        assert!(
            fold.snapshot(&gate, during + 1, true)
                .await
                .unwrap()
                .is_none(),
            "nothing changed: no rebuild"
        );
        // The end has passed, but not by a minute: not final yet.
        assert!(
            fold.snapshot(&gate, END + 59_999, true)
                .await
                .unwrap()
                .is_some_and(|s| !s.is_final)
        );
        assert!(
            fold.snapshot(&gate, END + FINAL_AFTER_MS, false)
                .await
                .unwrap()
                .is_none(),
            "a game of the window still waits to be archived: not final"
        );
        assert!(!fold.is_final());
        let last = fold
            .snapshot(&gate, END + FINAL_AFTER_MS, true)
            .await
            .unwrap()
            .unwrap();
        assert!(last.is_final && fold.is_final());
        let body: Value = serde_json::from_slice(&last.standings_body(MAX_STANDINGS)).unwrap();
        assert_eq!(body["final"], true);
        assert_eq!(body["eligible"][0]["name"], "An");
        assert_eq!(body["eligible"][1]["name"], "2", "no stored name: the id");
        assert_eq!(body["progress"][0]["u"], "3");
        assert_eq!(body["progress"][0]["active"], true);
        // The names were read once: a known player is not asked for again.
        let reads = metrics::get(&gate.metrics().store_reads_total);
        assert_eq!(reads, 1 + 1 + 1, "cursor, one page, one name batch");
    }

    #[tokio::test]
    async fn rows_of_the_window_read_after_final_are_counted_and_rebuild_the_standings() {
        let store = FakeStore::open();
        store
            .rows
            .lock()
            .unwrap()
            .extend([row(1, 1, 2), row(2, 1, 2)]);
        let store = Arc::new(store);
        let gate = StoreGate::new(Arc::clone(&store), 1, Arc::new(PubMetrics::default()));
        let mut fold = Fold::new(Arc::new(rules()), 0);
        catch_up(&mut fold, &gate).await;
        let after = END + FINAL_AFTER_MS;
        let last = fold.snapshot(&gate, after, true).await.unwrap().unwrap();
        assert!(last.is_final);
        assert_eq!(last.standings.eligible.len(), 2);
        // A row after the end does not count and changes nothing.
        let mut outside = row(3, 3, 4);
        outside.end_ms = END;
        store.rows.lock().unwrap().push(outside);
        catch_up(&mut fold, &gate).await;
        assert_eq!(metrics::get(&gate.metrics().season_late_rows_total), 0);
        assert!(
            fold.snapshot(&gate, after + 2 * REBUILD_EVERY_MS, true)
                .await
                .unwrap()
                .is_none(),
            "a final season is not rebuilt by time alone"
        );
        // Two games of the window archived late: counted, folded, and the standings rebuilt.
        store
            .rows
            .lock()
            .unwrap()
            .extend([row(4, 3, 1), row(5, 3, 2)]);
        catch_up(&mut fold, &gate).await;
        assert_eq!(metrics::get(&gate.metrics().season_late_rows_total), 2);
        let rebuilt = fold
            .snapshot(&gate, after + 3 * REBUILD_EVERY_MS, true)
            .await
            .unwrap()
            .expect("rebuilt");
        assert!(rebuilt.is_final);
        assert_eq!(rebuilt.standings.eligible.len(), 3, "3 played twice now");
        assert_eq!(rebuilt.updated_ms, after + 3 * REBUILD_EVERY_MS);
        assert!(
            fold.snapshot(&gate, after + 4 * REBUILD_EVERY_MS, true)
                .await
                .unwrap()
                .is_none(),
            "once only"
        );
    }

    #[tokio::test]
    async fn the_task_waits_for_the_archive_backlog_before_final_then_tails_slowly() {
        let mut past = rules();
        past.end_ms = unix_ms() - 2 * FINAL_AFTER_MS;
        past.start_ms = past.end_ms - HOUR;
        let end_ms = past.end_ms;
        let gate = gate(FakeStore::open());
        let board = SeasonBoard::new(past);
        let backlog = ArchiveBacklog::new(Vec::new());
        let mut fold = Fold::new(board.rules(), 0);
        // A game that ended before the season's end is still being written.
        backlog.begin_take();
        backlog.end_take(Some(end_ms - 1));
        assert_eq!(
            advance(&board, &gate, &backlog, &mut fold).await,
            TAIL_EVERY
        );
        assert!(board.snapshot().is_some_and(|s| !s.is_final));
        // One that ended after it does not hold the season back.
        backlog.archived();
        backlog.begin_take();
        backlog.end_take(Some(end_ms));
        assert_eq!(
            advance(&board, &gate, &backlog, &mut fold).await,
            FINAL_TAIL_EVERY
        );
        assert!(board.snapshot().is_some_and(|s| s.is_final));
    }

    #[tokio::test]
    async fn a_task_marks_the_board_final_and_stops_reading() {
        let mut past = rules();
        past.end_ms = unix_ms() - 2 * FINAL_AFTER_MS;
        past.start_ms = past.end_ms - HOUR;
        let store = FakeStore::open();
        let store_gate = Arc::new(gate(store));
        let board = Arc::new(SeasonBoard::new(past));
        let (stop, stopped) = watch::channel(false);
        let task = tokio::spawn(run(
            Arc::clone(&board),
            Arc::clone(&store_gate),
            Arc::new(ArchiveBacklog::new(Vec::new())),
            stopped,
        ));
        for _ in 0..500 {
            if board.snapshot().is_some() {
                break;
            }
            sleep(Duration::from_millis(5)).await;
        }
        assert!(board.snapshot().is_some_and(|s| s.is_final));
        let reads = metrics::get(&store_gate.metrics().store_reads_total);
        sleep(Duration::from_millis(50)).await;
        assert_eq!(metrics::get(&store_gate.metrics().store_reads_total), reads);
        stop.send_replace(true);
        task.await.unwrap();
    }

    fn configured(rules: SeasonRules) -> ConfiguredSeason {
        ConfiguredSeason {
            rules,
            amend_final: false,
        }
    }

    #[test]
    fn a_reload_amends_exclusions_and_void_windows_only() {
        let seasons = Seasons::new(vec![rules()]);
        let board = Arc::clone(&seasons.boards()[0]);
        let s1 = |outcome| vec![("s1".to_owned(), outcome)];
        assert_eq!(
            seasons.reload(vec![configured(rules())]),
            s1(Reload::Unchanged)
        );
        let mut amended = rules();
        amended.exclude.insert(9);
        amended.void.push(VoidWindow {
            from_ms: END - 3 * HOUR,
            to_ms: END - 2 * HOUR,
            reason: "server incident".to_owned(),
        });
        assert_eq!(
            seasons.reload(vec![configured(amended.clone())]),
            s1(Reload::Replay)
        );
        assert_eq!((board.rules().as_ref(), board.generation()), (&amended, 1));
        assert_eq!(
            seasons.reload(vec![configured(amended.clone())]),
            s1(Reload::Unchanged)
        );

        // A frozen field refuses the season's whole change, its amendments included.
        let mut frozen = amended.clone();
        frozen.exclude.clear();
        frozen.min_games = 5;
        frozen.time_control = Some(Control::parse("3+2").unwrap());
        assert_eq!(
            seasons.reload(vec![configured(frozen)]),
            s1(Reload::Refused(vec!["min_games", "time_control"]))
        );
        assert_eq!((board.rules().as_ref(), board.generation()), (&amended, 1));

        // Added and removed seasons wait for a restart.
        let mut other = rules();
        other.id = "s2".to_owned();
        assert_eq!(
            seasons.reload(vec![configured(other)]),
            vec![
                ("s1".to_owned(), Reload::Removed),
                ("s2".to_owned(), Reload::Added)
            ]
        );
        assert!(seasons.get("s2").is_none() && seasons.get("s1").is_some());
    }

    #[test]
    fn final_standings_are_amended_only_with_amend_final() {
        let board = SeasonBoard::new(rules());
        let state = SeasonState::new(rules());
        board.publish(SeasonSnapshot::build(
            board.rules(),
            state.standings(END),
            Vec::new(),
            HashMap::new(),
            END + FINAL_AFTER_MS,
            true,
            0,
        ));
        let mut amended = rules();
        amended.exclude.insert(9);
        assert_eq!(board.amend(amended.clone(), false), Reload::RefusedFinal);
        assert_eq!((board.rules().as_ref(), board.generation()), (&rules(), 0));
        // A frozen field is still refused first, and an unchanged block is not an amendment.
        let mut frozen = amended.clone();
        frozen.max_rd = 100;
        assert_eq!(board.amend(frozen, true), Reload::Refused(vec!["max_rd"]));
        assert_eq!(board.amend(rules(), false), Reload::Unchanged);
        assert_eq!(board.amend(amended.clone(), true), Reload::Replay);
        assert_eq!((board.rules().as_ref(), board.generation()), (&amended, 1));
        let admin = serde_json::to_value(board.snapshot().unwrap().admin_json(1, 1)).unwrap();
        assert_eq!(
            (admin["revision"].clone(), admin["replaying"].clone()),
            (json!(0), json!(true))
        );
    }

    /// The board's snapshot once `want` holds for it (5 s at most).
    async fn published(
        board: &SeasonBoard,
        want: impl Fn(&SeasonSnapshot) -> bool,
    ) -> Arc<SeasonSnapshot> {
        for _ in 0..1_000 {
            if let Some(snapshot) = board.snapshot().filter(|s| want(s)) {
                return snapshot;
            }
            sleep(Duration::from_millis(5)).await;
        }
        panic!("no such snapshot was published");
    }

    #[tokio::test]
    async fn an_amended_season_is_folded_again_and_equals_a_fresh_fold() {
        let rows = vec![
            row(1, 1, 2),
            row(2, 1, 9),
            row(3, 9, 2),
            row(4, 3, 1),
            row(5, 2, 3),
            row(6, 1, 3),
        ];
        let store = FakeStore::open();
        store.rows.lock().unwrap().extend(rows.clone());
        let store_gate = Arc::new(gate(store));
        let board = Arc::new(SeasonBoard::new(rules()));
        let (stop, stopped) = watch::channel(false);
        let task = tokio::spawn(run(
            Arc::clone(&board),
            Arc::clone(&store_gate),
            Arc::new(ArchiveBacklog::new(Vec::new())),
            stopped,
        ));
        let before = published(&board, |_| true).await;
        assert!(before.place(9).is_some());

        let mut amended = rules();
        amended.exclude.insert(9);
        amended.void.push(VoidWindow {
            from_ms: rows[3].start_ms,
            to_ms: rows[3].start_ms + 1,
            reason: "server incident".to_owned(),
        });
        assert_eq!(board.amend(amended.clone(), false), Reload::Replay);
        let after = published(&board, |s| !s.rules.exclude.is_empty()).await;
        assert!(after.updated_ms >= before.updated_ms);
        assert_eq!((before.revision, after.revision), (0, 1));
        assert!(
            after.place(9).is_none(),
            "a disqualified player leaves the table"
        );

        // The same rows folded from scratch with the amended rules.
        let fresh_store = FakeStore::open();
        fresh_store.rows.lock().unwrap().extend(rows);
        let fresh_gate = gate(fresh_store);
        let mut fresh = Fold::new(Arc::new(amended), 1);
        catch_up(&mut fresh, &fresh_gate).await;
        let expected = fresh
            .snapshot(&fresh_gate, after.updated_ms, true)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(after.standings, expected.standings);
        assert_eq!(after.skipped, expected.skipped);
        let skipped: HashMap<&str, u64> =
            after.skipped.iter().map(|(k, n)| (k.name(), *n)).collect();
        assert_eq!((skipped["excluded"], skipped["void"]), (2, 1));
        let admin = serde_json::to_value(after.admin_json(10, board.generation())).unwrap();
        assert_eq!(admin["skipped"]["excluded"], 2);
        assert_eq!(admin["rules"]["excluded"], 1);
        assert_eq!(admin["rules"]["void"][0]["reason"], "server incident");
        assert_eq!(
            (admin["revision"].clone(), admin["replaying"].clone()),
            (json!(1), json!(false))
        );
        let public: Value = serde_json::from_slice(&after.standings_body(1)).unwrap();
        assert_eq!(public["revision"], 1);
        stop.send_replace(true);
        task.await.unwrap();
    }

    #[test]
    fn rendered_bodies_are_json_and_respect_the_limit() {
        let mut state = SeasonState::new(rules());
        for (seq, (w, b)) in [(1, 2), (1, 3), (2, 3), (4, 5)].into_iter().enumerate() {
            let _ = state.apply(&row(seq as u64 + 1, w, b));
        }
        let names = HashMap::from([(1, Arc::from("A \"1\""))]);
        let snapshot = SeasonSnapshot::build(
            Arc::new(rules()),
            state.standings(END - HOUR),
            state.skipped().collect(),
            names,
            7,
            false,
            0,
        );
        for limit in [1, 2, MAX_STANDINGS] {
            let body: Value = serde_json::from_slice(&snapshot.standings_body(limit)).unwrap();
            assert!(body["eligible"].as_array().unwrap().len() <= limit);
            assert!(body["progress"].as_array().unwrap().len() <= limit);
            assert_eq!(body["updated_ms"], 7);
            assert_eq!(body["season"]["perf"], "blitz");
        }
        let player: Value =
            serde_json::from_slice(&snapshot.player_body("s1", 1).unwrap()).unwrap();
        assert_eq!(
            (
                player["rank"].clone(),
                player["name"].clone(),
                player["season"].clone()
            ),
            (json!(1), json!("A \"1\""), json!("s1"))
        );
        let pending: Value =
            serde_json::from_slice(&snapshot.player_body("s1", 4).unwrap()).unwrap();
        assert_eq!(pending["rank"], Value::Null);
        assert!(snapshot.player_body("s1", 99).is_none());
        let admin = serde_json::to_value(snapshot.admin_json(100, 0)).unwrap();
        assert_eq!(admin["eligible"][0]["rank"], 1);
        assert!(admin["eligible"][0].get("missing").is_none());
        assert_eq!(admin["ineligible"][0]["missing"], json!(["games"]));
        assert_eq!(
            admin["skipped"].as_object().unwrap().len(),
            Skip::COUNTED.len()
        );
        assert_eq!(admin["skipped"]["seen"], Value::Null);
        let head: Value = serde_json::from_slice(&snapshot.standings_body(1)).unwrap();
        assert_eq!(
            head["rules"],
            json!({
                "min_games": 2, "min_opponents": 1, "max_rd": 500, "active_days": 14,
                "pair_day_cap": 10, "min_plies": 0, "sessions": [], "time_control": null,
                "excluded": 0, "void": []
            })
        );
        assert!(
            head.get("skipped").is_none(),
            "the skip counts are for the organiser"
        );
        let empty: Value = serde_json::from_slice(
            &SeasonSnapshot::build(
                Arc::new(rules()),
                Standings::default(),
                Vec::new(),
                HashMap::new(),
                0,
                true,
                0,
            )
            .standings_body(10),
        )
        .unwrap();
        assert_eq!(
            (empty["eligible"].clone(), empty["final"].clone()),
            (json!([]), json!(true))
        );
    }
}
