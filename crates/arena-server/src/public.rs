//! The public read API `/pub/v1` on the TLS listener (D-54): unauthenticated, `GET` and `HEAD`
//! only, CORS `*` without credentials, every answer `{"code","message"}` JSON on error.
//!
//! **No store read per request.** Every endpoint is served from memory:
//!
//! | endpoint | source | `Cache-Control` |
//! |---|---|---|
//! | `/live` | the shards' live snapshots, rendered at most once a second (rated games only, the `pub.live_limit` highest by average rating) | `max-age=1` |
//! | `/leaderboard/{perf}` | bytes rendered by the refresh task, one query per perf every `pub.lb_refresh_s` | `max-age=30` |
//! | `/games/{id}` | a bounded LRU of rendered games (`pub.game_cache`); a miss reads the store once | `max-age=86400, immutable`; a 404 is cached 5 s |
//! | `/seasons`, `/seasons/{id}/standings`, `/seasons/{id}/players/{user}` | the season folds' snapshots (`crate::season_task`) | `max-age=5` (`3600` once final) |
//!
//! Only cache misses of `/games/{id}` and the leaderboard refresh read the store, through one
//! [`StoreGate`] of `pub.read_concurrency` permits; the season folds read through a gate of
//! their own (`season_task::SEASON_READERS`), so a boot replay never delays a miss. A miss that
//! cannot get a permit within
//! [`PERMIT_WAIT`] is `503 busy`. Rated archived games only: an unrated or unknown game is a 404.
//!
//! **Limits.** Per network (IPv4 /24, IPv6 /48, salted keys of `admission`; the listener puts
//! them on the request as [`NetKey`]) a token bucket of `pub.rate_per_s` and `pub.rate_burst`
//! answers `429` with `Retry-After`; one bucket of `pub.global_rate_per_s` for everyone answers
//! `503`. The per-network map is bounded ([`MAX_NETWORKS`]) and pruned of idle buckets; while a
//! shard of it is full, networks without a bucket share one overflow bucket of the per-network
//! rate.
//!
//! **Validation** is that of the admin API (`crate::rest`): ids, perfs, user ids, query keys and
//! limit ranges are checked totally; an unknown or repeated query key is a 400.

use std::borrow::Cow;
use std::collections::{BTreeMap, HashMap};
use std::convert::Infallible;
use std::sync::atomic::AtomicU64;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};

use arc_swap::ArcSwapOption;
use arena_core::glicko2::Rating;
use arena_core::ids::GameId;
use arena_core::season::{DAY_MS, SeasonRow, SeasonRules};
use arena_store::{
    ArchivedGame, ErrorClass, LEADERBOARD_SCAN, LeaderRow, LeaderboardQuery, Reader, StoreError,
};
use axum::Router;
use axum::body::Body;
use axum::extract::{FromRequestParts, Path, RawQuery, State};
use axum::http::request::Parts;
use axum::http::{HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use bytes::Bytes;
use serde::Serialize;
use tokio::sync::{Semaphore, SemaphorePermit, watch};
use tokio::task::JoinHandle;
use tokio::time::{sleep, timeout};

use crate::bucket::TokenBucket;
use crate::config::PubSection;
use crate::conn::unix_ms;
use crate::driver::ArchiveBacklog;
use crate::lobby::Perf;
use crate::metrics;
use crate::rest::{
    ApiError, find, game_id, game_json, number, perf_param, query, season_param, user_id,
};
use crate::season_task::{self, DEFAULT_STANDINGS, MAX_STANDINGS, Seasons};
use crate::shard::{LiveRow, Shared};
use crate::supervisor::Supervisor;

/// How long a cache miss waits for a store permit before it is `503 busy`.
pub const PERMIT_WAIT: Duration = Duration::from_millis(250);
/// `/live` is rendered at most this often.
pub const LIVE_EVERY: Duration = Duration::from_secs(1);
/// A game that is not served (unknown, unrated, not archived yet) is remembered this long.
pub const MISSING_TTL: Duration = Duration::from_secs(5);
/// Players of a leaderboard.
pub const BOARD_SIZE: u32 = 100;
/// Most networks with a live rate bucket ([`LIMIT_SHARDS`] maps of this share each).
pub const MAX_NETWORKS: usize = 65_536;
const LIMIT_SHARDS: usize = 64;
/// At most one log line per this long for failing public store reads.
const STORE_ERROR_LOG_EVERY: Duration = Duration::from_secs(10);

const JSON: &str = "application/json";
const CACHE_LIVE: &str = "public, max-age=1";
const CACHE_BOARD: &str = "public, max-age=30";
const CACHE_GAME: &str = "public, max-age=86400, immutable";
const CACHE_MISSING: &str = "public, max-age=5";
const CACHE_SEASON: &str = "public, max-age=5";
const CACHE_FINAL: &str = "public, max-age=3600";
const CACHE_NONE: &str = "no-store";

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(PoisonError::into_inner)
}

/// JSON bytes of `value`; `None` (logged) if it cannot be encoded.
pub fn encode<T: Serialize>(value: &T) -> Option<Bytes> {
    match serde_json::to_vec(value) {
        Ok(body) => Some(Bytes::from(body)),
        Err(error) => {
            tracing::error!(%error, "public response could not be serialised");
            None
        }
    }
}

// ---- the request's network ------------------------------------------------------------

/// The salted key of the client's network (`Admission`), set on every request by the listener.
/// A request without one (only possible in tests) counts as network 0.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct NetKey(pub u64);

impl<S: Send + Sync> FromRequestParts<S> for NetKey {
    type Rejection = Infallible;

    async fn from_request_parts(parts: &mut Parts, _state: &S) -> Result<Self, Infallible> {
        Ok(parts
            .extensions
            .get::<NetKey>()
            .copied()
            .unwrap_or_default())
    }
}

// ---- store access ---------------------------------------------------------------------

/// What the public side reads from the store; [`Reader`] in production, a double in tests.
pub trait PubStore: Send + Sync + 'static {
    fn game(
        &self,
        id: u64,
    ) -> impl Future<Output = Result<Option<ArchivedGame>, StoreError>> + Send + '_;
    fn names<'a>(
        &'a self,
        users: &'a [u64],
    ) -> impl Future<Output = Result<HashMap<u64, String>, StoreError>> + Send + 'a;
    fn leaderboard<'a>(
        &'a self,
        q: &'a LeaderboardQuery,
    ) -> impl Future<Output = Result<Vec<LeaderRow>, StoreError>> + Send + 'a;
    fn season_rows(
        &self,
        after_seq: u64,
        limit: u32,
    ) -> impl Future<Output = Result<Vec<SeasonRow>, StoreError>> + Send + '_;
    fn season_cursor(
        &self,
        start_ms: u64,
    ) -> impl Future<Output = Result<u64, StoreError>> + Send + '_;
}

impl PubStore for Reader {
    fn game(
        &self,
        id: u64,
    ) -> impl Future<Output = Result<Option<ArchivedGame>, StoreError>> + Send + '_ {
        Reader::game(self, id)
    }
    fn names<'a>(
        &'a self,
        users: &'a [u64],
    ) -> impl Future<Output = Result<HashMap<u64, String>, StoreError>> + Send + 'a {
        Reader::names(self, users)
    }
    fn leaderboard<'a>(
        &'a self,
        q: &'a LeaderboardQuery,
    ) -> impl Future<Output = Result<Vec<LeaderRow>, StoreError>> + Send + 'a {
        Reader::leaderboard(self, q)
    }
    fn season_rows(
        &self,
        after_seq: u64,
        limit: u32,
    ) -> impl Future<Output = Result<Vec<SeasonRow>, StoreError>> + Send + '_ {
        Reader::season_rows(self, after_seq, limit)
    }
    fn season_cursor(
        &self,
        start_ms: u64,
    ) -> impl Future<Output = Result<u64, StoreError>> + Send + '_ {
        Reader::season_cursor(self, start_ms)
    }
}

/// A permit of a [`StoreGate`]: every read takes one, so at most `pub.read_concurrency` plus
/// `season_task::SEASON_READERS` reader connections are ever busy for the public side.
pub struct Permit<'a> {
    _held: SemaphorePermit<'a>,
}

/// The public side's only way to the store: bounded by its permits, every read counted.
pub struct StoreGate<S> {
    store: Arc<S>,
    permits: Semaphore,
    metrics: Arc<PubMetrics>,
}

impl<S: PubStore> StoreGate<S> {
    pub fn new(store: Arc<S>, permits: usize, metrics: Arc<PubMetrics>) -> Self {
        Self {
            store,
            permits: Semaphore::new(permits.max(1)),
            metrics,
        }
    }

    pub fn metrics(&self) -> &PubMetrics {
        &self.metrics
    }

    /// Waits for a permit (the refresh and fold tasks). The semaphore is never closed; were it,
    /// the read would be refused as busy.
    pub async fn permit(&self) -> Result<Permit<'_>, StoreError> {
        self.permits
            .acquire()
            .await
            .map(|held| Permit { _held: held })
            .map_err(|_| StoreError::Busy { retries: 0 })
    }

    /// A permit within [`PERMIT_WAIT`] (a request's cache miss), or `None`.
    pub async fn try_permit(&self) -> Option<Permit<'_>> {
        match timeout(PERMIT_WAIT, self.permits.acquire()).await {
            Ok(Ok(held)) => Some(Permit { _held: held }),
            _ => None,
        }
    }

    fn count(&self) {
        metrics::inc(&self.metrics.store_reads_total);
    }

    pub async fn game(
        &self,
        _permit: &Permit<'_>,
        id: u64,
    ) -> Result<Option<ArchivedGame>, StoreError> {
        self.count();
        self.store.game(id).await
    }

    pub async fn names(
        &self,
        _permit: &Permit<'_>,
        users: &[u64],
    ) -> Result<HashMap<u64, String>, StoreError> {
        self.count();
        self.store.names(users).await
    }

    pub async fn leaderboard(
        &self,
        _permit: &Permit<'_>,
        q: &LeaderboardQuery,
    ) -> Result<Vec<LeaderRow>, StoreError> {
        self.count();
        self.store.leaderboard(q).await
    }

    pub async fn season_rows(
        &self,
        _permit: &Permit<'_>,
        after_seq: u64,
        limit: u32,
    ) -> Result<Vec<SeasonRow>, StoreError> {
        self.count();
        self.store.season_rows(after_seq, limit).await
    }

    pub async fn season_cursor(
        &self,
        _permit: &Permit<'_>,
        start_ms: u64,
    ) -> Result<u64, StoreError> {
        self.count();
        self.store.season_cursor(start_ms).await
    }
}

// ---- metrics --------------------------------------------------------------------------

/// The endpoints, a closed set of metrics labels.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Endpoint {
    Live = 0,
    Leaderboard = 1,
    Game = 2,
    Seasons = 3,
    Standings = 4,
    Player = 5,
}

impl Endpoint {
    pub const ALL: [Endpoint; 6] = [
        Endpoint::Live,
        Endpoint::Leaderboard,
        Endpoint::Game,
        Endpoint::Seasons,
        Endpoint::Standings,
        Endpoint::Player,
    ];

    pub const fn label(self) -> &'static str {
        match self {
            Endpoint::Live => "live",
            Endpoint::Leaderboard => "leaderboard",
            Endpoint::Game => "game",
            Endpoint::Seasons => "seasons",
            Endpoint::Standings => "standings",
            Endpoint::Player => "player",
        }
    }
}

/// Status labels of `arena_pub_responses_total`.
const STATUS_LABELS: [&str; 7] = ["200", "400", "404", "429", "500", "503", "other"];

fn status_index(status: StatusCode) -> usize {
    match status.as_u16() {
        200 => 0,
        400 => 1,
        404 => 2,
        429 => 3,
        500 => 4,
        503 => 5,
        _ => 6,
    }
}

/// Counters of the public API and its tasks. No address, network key, user or game id is a
/// label.
#[derive(Default)]
pub struct PubMetrics {
    requests_total: [AtomicU64; Endpoint::ALL.len()],
    responses_total: [AtomicU64; STATUS_LABELS.len()],
    /// Store queries of the public API, the leaderboard refresh and the season folds.
    pub store_reads_total: AtomicU64,
    pub game_cache_hits_total: AtomicU64,
    pub game_cache_misses_total: AtomicU64,
    pub live_renders_total: AtomicU64,
    pub leaderboard_refreshes_total: AtomicU64,
    /// Failed leaderboard refreshes and season fold reads (retried).
    pub refresh_failures_total: AtomicU64,
    pub season_rows_total: AtomicU64,
    /// Rows inside a season's window read after the season turned final (`season_task`).
    pub season_late_rows_total: AtomicU64,
    /// `429`: a network over its rate.
    pub rate_limited_total: AtomicU64,
    /// `503`: everyone together over the global rate.
    pub overloaded_total: AtomicU64,
    /// `503 busy`: no store permit within [`PERMIT_WAIT`].
    pub busy_total: AtomicU64,
    /// Failed store reads of `/pub/v1/games/{id}` (logged at most once per
    /// [`STORE_ERROR_LOG_EVERY`]).
    pub store_errors_total: AtomicU64,
    store_error_logged: Mutex<Option<Instant>>,
}

impl PubMetrics {
    /// Counts a failed store read of a request; logs it unless one was logged within
    /// [`STORE_ERROR_LOG_EVERY`] (a failing store must not flood the log once per request).
    fn store_failed(&self, error: &StoreError) -> PubError {
        metrics::inc(&self.store_errors_total);
        let now = Instant::now();
        let mut logged = lock(&self.store_error_logged);
        if logged.is_none_or(|at| now.duration_since(at) >= STORE_ERROR_LOG_EVERY) {
            *logged = Some(now);
            drop(logged);
            tracing::error!(
                %error,
                failures = metrics::get(&self.store_errors_total),
                "public read failed"
            );
        }
        PubError::store(error)
    }

    fn answered(&self, endpoint: Endpoint, status: StatusCode) {
        metrics::inc(&self.requests_total[endpoint as usize]);
        metrics::inc(&self.responses_total[status_index(status)]);
    }

    pub fn requests(&self, endpoint: Endpoint) -> u64 {
        metrics::get(&self.requests_total[endpoint as usize])
    }

    /// Every series with its current value.
    pub fn visit(
        &self,
        mut f: impl FnMut(&'static str, Option<(&'static str, &'static str)>, u64),
    ) {
        for endpoint in Endpoint::ALL {
            f(
                "arena_pub_requests_total",
                Some(("endpoint", endpoint.label())),
                self.requests(endpoint),
            );
        }
        for (i, label) in STATUS_LABELS.iter().enumerate() {
            f(
                "arena_pub_responses_total",
                Some(("status", label)),
                metrics::get(&self.responses_total[i]),
            );
        }
        let plain: [(&'static str, &AtomicU64); 12] = [
            ("arena_pub_store_reads_total", &self.store_reads_total),
            (
                "arena_pub_game_cache_hits_total",
                &self.game_cache_hits_total,
            ),
            (
                "arena_pub_game_cache_misses_total",
                &self.game_cache_misses_total,
            ),
            ("arena_pub_live_renders_total", &self.live_renders_total),
            (
                "arena_pub_leaderboard_refreshes_total",
                &self.leaderboard_refreshes_total,
            ),
            (
                "arena_pub_refresh_failures_total",
                &self.refresh_failures_total,
            ),
            ("arena_pub_season_rows_total", &self.season_rows_total),
            ("arena_season_late_rows_total", &self.season_late_rows_total),
            ("arena_pub_rate_limited_total", &self.rate_limited_total),
            ("arena_pub_overloaded_total", &self.overloaded_total),
            ("arena_pub_busy_total", &self.busy_total),
            ("arena_pub_store_errors_total", &self.store_errors_total),
        ];
        for (name, counter) in plain {
            f(name, None, metrics::get(counter));
        }
    }
}

// ---- rate limits ----------------------------------------------------------------------

/// Why a request was refused before any work.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Limited {
    /// The network is over `pub.rate_per_s` (429).
    Network,
    /// Everyone together is over `pub.global_rate_per_s` (503).
    Global,
}

/// Per-network buckets (bounded, pruned), the overflow bucket of the networks that find their
/// shard full, and one global bucket.
struct Limiter {
    rate_per_s: u32,
    burst: u32,
    nets: Box<[Mutex<HashMap<u64, TokenBucket>>]>,
    overflow: Mutex<TokenBucket>,
    global: Mutex<TokenBucket>,
    epoch: Instant,
}

impl Limiter {
    fn new(cfg: &PubSection) -> Self {
        Self {
            rate_per_s: cfg.rate_per_s,
            burst: cfg.rate_burst,
            nets: (0..LIMIT_SHARDS).map(|_| Mutex::default()).collect(),
            overflow: Mutex::new(TokenBucket::new(cfg.rate_per_s, cfg.rate_burst, 0)),
            global: Mutex::new(TokenBucket::new(
                cfg.global_rate_per_s,
                cfg.global_rate_per_s,
                0,
            )),
            epoch: Instant::now(),
        }
    }

    fn now_ms(&self) -> u64 {
        u64::try_from(self.epoch.elapsed().as_millis()).unwrap_or(u64::MAX)
    }

    /// The network's bucket first (a flood from one network does not spend everyone's
    /// tokens; a network that finds its shard full spends the overflow bucket), then the global
    /// one.
    fn check(&self, net: u64, now_ms: u64) -> Result<(), Limited> {
        {
            let mut nets = lock(&self.nets[(net as usize) % LIMIT_SHARDS]);
            if !nets.contains_key(&net) && nets.len() >= MAX_NETWORKS / LIMIT_SHARDS {
                nets.retain(|_, b| !b.is_idle(now_ms));
            }
            let allowed = if nets.contains_key(&net) || nets.len() < MAX_NETWORKS / LIMIT_SHARDS {
                nets.entry(net)
                    .or_insert_with(|| TokenBucket::new(self.rate_per_s, self.burst, now_ms))
                    .allow(now_ms)
            } else {
                drop(nets);
                lock(&self.overflow).allow(now_ms)
            };
            if !allowed {
                return Err(Limited::Network);
            }
        }
        if lock(&self.global).allow(now_ms) {
            Ok(())
        } else {
            Err(Limited::Global)
        }
    }

    /// Drops buckets that have refilled completely.
    fn prune(&self) {
        let now = self.now_ms();
        for shard in &self.nets {
            lock(shard).retain(|_, b| !b.is_idle(now));
        }
    }

    #[cfg(test)]
    fn tracked(&self) -> usize {
        self.nets.iter().map(|s| lock(s).len()).sum()
    }
}

// ---- bounded LRU ----------------------------------------------------------------------

/// A least-recently-used map of at most `cap` entries: a use stamp per key and the keys by
/// stamp, so a lookup and an eviction are `O(log n)`.
struct Lru<V> {
    cap: usize,
    tick: u64,
    map: HashMap<u64, (V, u64)>,
    order: BTreeMap<u64, u64>,
}

impl<V: Clone> Lru<V> {
    fn new(cap: usize) -> Self {
        Self {
            cap: cap.max(1),
            tick: 0,
            map: HashMap::new(),
            order: BTreeMap::new(),
        }
    }

    fn get(&mut self, key: u64) -> Option<V> {
        self.tick += 1;
        let (value, stamp) = self.map.get_mut(&key)?;
        self.order.remove(stamp);
        *stamp = self.tick;
        self.order.insert(self.tick, key);
        Some(value.clone())
    }

    fn insert(&mut self, key: u64, value: V) {
        self.tick += 1;
        if let Some((_, stamp)) = self.map.remove(&key) {
            self.order.remove(&stamp);
        }
        while self.map.len() >= self.cap {
            let Some((_, oldest)) = self.order.pop_first() else {
                break;
            };
            self.map.remove(&oldest);
        }
        self.map.insert(key, (value, self.tick));
        self.order.insert(self.tick, key);
    }

    fn remove(&mut self, key: u64) {
        if let Some((_, stamp)) = self.map.remove(&key) {
            self.order.remove(&stamp);
        }
    }

    fn len(&self) -> usize {
        self.map.len()
    }
}

/// What `/games/{id}` remembers of a game.
#[derive(Clone)]
enum Cached {
    /// The rendered game.
    Game(Bytes),
    /// Not served (unknown, unrated or not archived yet) until then.
    Missing(Instant),
}

/// The game cache: rendered games and short-lived misses.
struct GameCache {
    lru: Lru<Cached>,
}

impl GameCache {
    fn get(&mut self, id: u64, now: Instant) -> Option<Cached> {
        match self.lru.get(id)? {
            Cached::Missing(until) if until <= now => {
                self.lru.remove(id);
                None
            }
            hit => Some(hit),
        }
    }

    fn put(&mut self, id: u64, entry: Cached) {
        self.lru.insert(id, entry);
    }
}

// ---- the public state -----------------------------------------------------------------

/// The leaderboard filters of `[pub]`, shared with the admin route.
#[derive(Debug, Clone, Copy)]
pub struct BoardRules {
    pub min_games: u32,
    pub max_rd: u16,
    pub active_days: u32,
}

impl BoardRules {
    pub fn from_config(cfg: &PubSection) -> Self {
        Self {
            min_games: cfg.lb_min_games,
            max_rd: cfg.lb_max_rd,
            active_days: cfg.lb_active_days,
        }
    }

    /// The query of `perf`'s best `limit` at `now_ms`.
    pub fn query(&self, perf: Perf, limit: u32, now_ms: u64) -> LeaderboardQuery {
        LeaderboardQuery {
            perf: perf.code(),
            min_games: self.min_games,
            max_rd: f64::from(self.max_rd),
            active_since_ms: now_ms
                .saturating_sub(u64::from(self.active_days).saturating_mul(DAY_MS)),
            limit,
            scan_cap: LEADERBOARD_SCAN,
        }
    }
}

/// What [`start`] needs.
pub struct PublicParams<S> {
    pub cfg: PubSection,
    pub seasons: Vec<SeasonRules>,
    /// Every game shard, for `/live`.
    pub shards: Vec<Arc<Shared>>,
    /// `None` with the in-memory journal: no archive, so games are 404 and leaderboards and
    /// seasons stay `warming`.
    pub store: Option<Arc<S>>,
    /// Ended games not archived yet: a season is final only once none of its games waits.
    pub backlog: Arc<ArchiveBacklog>,
}

/// The rendered `/live` and when it was rendered.
struct LiveBytes {
    at: Instant,
    body: Bytes,
}

/// The state behind `/pub/v1`.
pub struct Public<S> {
    cfg: PubSection,
    board: BoardRules,
    shards: Vec<Arc<Shared>>,
    gate: Option<Arc<StoreGate<S>>>,
    seasons: Arc<Seasons>,
    metrics: Arc<PubMetrics>,
    limiter: Limiter,
    live: Mutex<Option<LiveBytes>>,
    /// Rendered leaderboards, by position in `Perf::ALL`.
    boards: Vec<ArcSwapOption<Bytes>>,
    games: Mutex<GameCache>,
}

/// Builds the public state and spawns its tasks: the leaderboard refresh (with a store and
/// `pub.enabled`), one fold per season (with a store) and the pruning of the rate buckets. Every
/// task is a core task (D-34) and ends when `stop` turns true.
pub fn start<S: PubStore>(
    params: PublicParams<S>,
    supervisor: &Supervisor,
    stop: &watch::Receiver<bool>,
) -> (Arc<Public<S>>, Vec<JoinHandle<()>>) {
    let metrics = Arc::new(PubMetrics::default());
    let gate = params.store.as_ref().map(|store| {
        Arc::new(StoreGate::new(
            Arc::clone(store),
            params.cfg.read_concurrency,
            Arc::clone(&metrics),
        ))
    });
    // The season folds have a reader of their own: a boot replay never makes a request's
    // cache miss wait.
    let season_gate = params.store.map(|store| {
        Arc::new(StoreGate::new(
            store,
            season_task::SEASON_READERS,
            Arc::clone(&metrics),
        ))
    });
    let public = Arc::new(Public {
        board: BoardRules::from_config(&params.cfg),
        limiter: Limiter::new(&params.cfg),
        games: Mutex::new(GameCache {
            lru: Lru::new(params.cfg.game_cache),
        }),
        cfg: params.cfg,
        shards: params.shards,
        gate,
        seasons: Arc::new(Seasons::new(params.seasons)),
        metrics,
        live: Mutex::new(None),
        boards: Perf::ALL.iter().map(|_| ArcSwapOption::empty()).collect(),
    });
    let mut tasks = Vec::new();
    {
        let public = Arc::clone(&public);
        let mut stop = stop.clone();
        let guard = supervisor.guard("pub-prune");
        tasks.push(tokio::spawn(async move {
            let _guard = guard;
            loop {
                tokio::select! {
                    _ = stop.wait_for(|s| *s) => return,
                    () = sleep(Duration::from_secs(10)) => public.limiter.prune(),
                }
            }
        }));
    }
    if let Some(gate) = &public.gate
        && public.cfg.enabled
    {
        let public = Arc::clone(&public);
        let gate = Arc::clone(gate);
        let stop = stop.clone();
        let guard = supervisor.guard("pub-leaderboard");
        tasks.push(tokio::spawn(async move {
            let _guard = guard;
            refresh_boards(&public, &gate, stop).await;
        }));
    }
    if let Some(gate) = &season_gate {
        for board in public.seasons.boards() {
            let board = Arc::clone(board);
            let gate = Arc::clone(gate);
            let backlog = Arc::clone(&params.backlog);
            let stop = stop.clone();
            let guard = supervisor.guard(format!("season-{}", board.id()));
            tasks.push(tokio::spawn(async move {
                let _guard = guard;
                season_task::run(board, gate, backlog, stop).await;
            }));
        }
    }
    (public, tasks)
}

impl<S> Public<S> {
    pub fn metrics(&self) -> &Arc<PubMetrics> {
        &self.metrics
    }

    pub fn seasons(&self) -> &Arc<Seasons> {
        &self.seasons
    }

    pub fn board_rules(&self) -> BoardRules {
        self.board
    }

    pub fn enabled(&self) -> bool {
        self.cfg.enabled
    }

    /// Rendered games held by the cache.
    pub fn cached_games(&self) -> usize {
        lock(&self.games).lru.len()
    }
}

/// The `/pub/v1` routes (none when `pub.enabled` is off).
pub fn router<S: PubStore>(public: Arc<Public<S>>) -> Router {
    if !public.cfg.enabled {
        return Router::new();
    }
    Router::new()
        .route("/pub/v1/live", get(live::<S>))
        .route("/pub/v1/leaderboard/{perf}", get(leaderboard::<S>))
        .route("/pub/v1/games/{id}", get(game::<S>))
        .route("/pub/v1/seasons", get(seasons::<S>))
        .route("/pub/v1/seasons/{id}/standings", get(standings::<S>))
        .route("/pub/v1/seasons/{id}/players/{user}", get(player::<S>))
        .with_state(public)
}

// ---- answers --------------------------------------------------------------------------

/// A successful answer: JSON bytes and how long they may be cached.
struct Reply {
    body: Bytes,
    cache: &'static str,
}

/// A refused request.
#[derive(Debug)]
struct PubError {
    status: StatusCode,
    code: &'static str,
    message: &'static str,
    cache: &'static str,
    retry_after_s: Option<u32>,
}

impl PubError {
    const fn new(status: StatusCode, code: &'static str, message: &'static str) -> Self {
        Self {
            status,
            code,
            message,
            cache: CACHE_NONE,
            retry_after_s: None,
        }
    }

    const fn retry(mut self, seconds: u32) -> Self {
        self.retry_after_s = Some(seconds);
        self
    }

    fn warming() -> Self {
        Self::new(
            StatusCode::SERVICE_UNAVAILABLE,
            "warming",
            "the data is still being read, retry",
        )
        .retry(5)
    }

    fn busy() -> Self {
        Self::new(
            StatusCode::SERVICE_UNAVAILABLE,
            "busy",
            "too many reads in flight, retry",
        )
        .retry(1)
    }

    fn missing_game() -> Self {
        let mut error = Self::from(ApiError::not_found());
        error.cache = CACHE_MISSING;
        error
    }

    fn store(error: &StoreError) -> Self {
        if error.class() == ErrorClass::Retriable {
            Self::busy()
        } else {
            Self::new(
                StatusCode::INTERNAL_SERVER_ERROR,
                "internal",
                "internal error",
            )
        }
    }
}

impl From<ApiError> for PubError {
    fn from(e: ApiError) -> Self {
        Self::new(e.status, e.code, e.message)
    }
}

fn json_response(status: StatusCode, cache: &'static str, body: Bytes) -> Response {
    let mut response = Response::new(Body::from(body));
    *response.status_mut() = status;
    let h = response.headers_mut();
    h.insert(header::CONTENT_TYPE, HeaderValue::from_static(JSON));
    h.insert(header::CACHE_CONTROL, HeaderValue::from_static(cache));
    h.insert(
        header::ACCESS_CONTROL_ALLOW_ORIGIN,
        HeaderValue::from_static("*"),
    );
    h.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    response
}

impl<S: PubStore> Public<S> {
    /// Counts and shapes the answer of `endpoint`.
    fn answer(&self, endpoint: Endpoint, result: Result<Reply, PubError>) -> Response {
        let response = match result {
            Ok(reply) => json_response(StatusCode::OK, reply.cache, reply.body),
            Err(e) => {
                let body = serde_json::json!({ "code": e.code, "message": e.message });
                let mut response = json_response(e.status, e.cache, Bytes::from(body.to_string()));
                if let Some(seconds) = e.retry_after_s {
                    response
                        .headers_mut()
                        .insert(header::RETRY_AFTER, HeaderValue::from(seconds));
                }
                response
            }
        };
        self.metrics.answered(endpoint, response.status());
        response
    }

    /// The rate limits; see the module docs.
    fn admit(&self, net: NetKey) -> Result<(), PubError> {
        match self.limiter.check(net.0, self.limiter.now_ms()) {
            Ok(()) => Ok(()),
            Err(Limited::Network) => {
                metrics::inc(&self.metrics.rate_limited_total);
                Err(PubError::new(
                    StatusCode::TOO_MANY_REQUESTS,
                    "rate-limited",
                    "too many requests",
                )
                .retry(1))
            }
            Err(Limited::Global) => {
                metrics::inc(&self.metrics.overloaded_total);
                Err(PubError::new(
                    StatusCode::SERVICE_UNAVAILABLE,
                    "overloaded",
                    "the server is busy, retry",
                )
                .retry(1))
            }
        }
    }

    // ---- /live ----

    fn live_reply(&self, net: NetKey, raw: Option<&str>) -> Result<Reply, PubError> {
        self.admit(net)?;
        query(raw, &[])?;
        let mut slot = lock(&self.live);
        if let Some(live) = slot.as_ref()
            && live.at.elapsed() < LIVE_EVERY
        {
            return Ok(Reply {
                body: live.body.clone(),
                cache: CACHE_LIVE,
            });
        }
        let snapshots: Vec<Arc<[LiveRow]>> = self.shards.iter().map(|s| s.live()).collect();
        let body = render_live(&snapshots, self.cfg.live_limit, unix_ms()).ok_or(PubError::new(
            StatusCode::INTERNAL_SERVER_ERROR,
            "internal",
            "internal error",
        ))?;
        metrics::inc(&self.metrics.live_renders_total);
        *slot = Some(LiveBytes {
            at: Instant::now(),
            body: body.clone(),
        });
        Ok(Reply {
            body,
            cache: CACHE_LIVE,
        })
    }

    // ---- /leaderboard/{perf} ----

    fn board_reply(&self, net: NetKey, perf: &str, raw: Option<&str>) -> Result<Reply, PubError> {
        self.admit(net)?;
        let perf = perf_param(perf)?;
        query(raw, &[])?;
        let index = Perf::ALL.iter().position(|p| *p == perf).unwrap_or(0);
        let body = self.boards[index]
            .load_full()
            .ok_or_else(PubError::warming)?;
        Ok(Reply {
            body: Bytes::clone(&body),
            cache: CACHE_BOARD,
        })
    }

    // ---- /games/{id} ----

    async fn game_reply(
        &self,
        net: NetKey,
        id: &str,
        raw: Option<&str>,
    ) -> Result<Reply, PubError> {
        self.admit(net)?;
        let gid = game_id(id)?.get();
        query(raw, &[])?;
        if let Some(hit) = self.cached(gid) {
            return hit;
        }
        metrics::inc(&self.metrics.game_cache_misses_total);
        let Some(gate) = &self.gate else {
            return Err(PubError::missing_game());
        };
        let Some(permit) = gate.try_permit().await else {
            metrics::inc(&self.metrics.busy_total);
            return Err(PubError::busy());
        };
        // Another request may have filled the cache while this one waited for the permit.
        if let Some(hit) = self.cached(gid) {
            return hit;
        }
        let game = gate
            .game(&permit, gid)
            .await
            .map_err(|e| self.metrics.store_failed(&e))?;
        let Some(game) = game.filter(|g| g.summary.header.rated) else {
            lock(&self.games).put(gid, Cached::Missing(Instant::now() + MISSING_TTL));
            return Err(PubError::missing_game());
        };
        let (white, black) = (game.summary.header.white, game.summary.header.black);
        let names = gate
            .names(&permit, &[white, black])
            .await
            .map_err(|e| self.metrics.store_failed(&e))?;
        drop(permit);
        let name = |user: u64| {
            names.get(&user).map_or_else(
                || Cow::Owned(user.to_string()),
                |n| Cow::Borrowed(n.as_str()),
            )
        };
        let body = encode(&PubGameJson {
            game: game_json(&game),
            wn: name(white),
            bn: name(black),
        })
        .ok_or(PubError::new(
            StatusCode::INTERNAL_SERVER_ERROR,
            "internal",
            "internal error",
        ))?;
        lock(&self.games).put(gid, Cached::Game(body.clone()));
        Ok(Reply {
            body,
            cache: CACHE_GAME,
        })
    }

    fn cached(&self, gid: u64) -> Option<Result<Reply, PubError>> {
        let hit = lock(&self.games).get(gid, Instant::now())?;
        metrics::inc(&self.metrics.game_cache_hits_total);
        Some(match hit {
            Cached::Game(body) => Ok(Reply {
                body,
                cache: CACHE_GAME,
            }),
            Cached::Missing(_) => Err(PubError::missing_game()),
        })
    }

    // ---- /seasons ----

    fn seasons_reply(&self, net: NetKey, raw: Option<&str>) -> Result<Reply, PubError> {
        self.admit(net)?;
        query(raw, &[])?;
        let body = season_task::render_list(&self.seasons).ok_or(PubError::new(
            StatusCode::INTERNAL_SERVER_ERROR,
            "internal",
            "internal error",
        ))?;
        Ok(Reply {
            body,
            cache: CACHE_SEASON,
        })
    }

    fn standings_reply(&self, net: NetKey, id: &str, raw: Option<&str>) -> Result<Reply, PubError> {
        self.admit(net)?;
        let board = season_param(&self.seasons, id)?;
        let pairs = query(raw, &["limit"])?;
        let limit = match find(&pairs, "limit") {
            None => DEFAULT_STANDINGS,
            Some(text) => number(text)
                .and_then(|n| usize::try_from(n).ok())
                .filter(|n| (1..=MAX_STANDINGS).contains(n))
                .ok_or(PubError::from(ApiError::bad(
                    "bad-limit",
                    "limit must be 1..=500",
                )))?,
        };
        let snapshot = board.snapshot().ok_or_else(PubError::warming)?;
        Ok(Reply {
            body: snapshot.standings_body(limit),
            cache: if snapshot.is_final {
                CACHE_FINAL
            } else {
                CACHE_SEASON
            },
        })
    }

    fn player_reply(
        &self,
        net: NetKey,
        id: &str,
        user: &str,
        raw: Option<&str>,
    ) -> Result<Reply, PubError> {
        self.admit(net)?;
        let board = season_param(&self.seasons, id)?;
        let user = user_id(user)?;
        query(raw, &[])?;
        let snapshot = board.snapshot().ok_or_else(PubError::warming)?;
        let body = snapshot
            .player_body(board.id(), user)
            .ok_or_else(|| PubError::from(ApiError::not_found()))?;
        Ok(Reply {
            body,
            cache: if snapshot.is_final {
                CACHE_FINAL
            } else {
                CACHE_SEASON
            },
        })
    }
}

async fn live<S: PubStore>(
    State(p): State<Arc<Public<S>>>,
    net: NetKey,
    RawQuery(raw): RawQuery,
) -> Response {
    p.answer(Endpoint::Live, p.live_reply(net, raw.as_deref()))
}

async fn leaderboard<S: PubStore>(
    State(p): State<Arc<Public<S>>>,
    net: NetKey,
    Path(perf): Path<String>,
    RawQuery(raw): RawQuery,
) -> Response {
    p.answer(
        Endpoint::Leaderboard,
        p.board_reply(net, &perf, raw.as_deref()),
    )
}

async fn game<S: PubStore>(
    State(p): State<Arc<Public<S>>>,
    net: NetKey,
    Path(id): Path<String>,
    RawQuery(raw): RawQuery,
) -> Response {
    let result = p.game_reply(net, &id, raw.as_deref()).await;
    p.answer(Endpoint::Game, result)
}

async fn seasons<S: PubStore>(
    State(p): State<Arc<Public<S>>>,
    net: NetKey,
    RawQuery(raw): RawQuery,
) -> Response {
    p.answer(Endpoint::Seasons, p.seasons_reply(net, raw.as_deref()))
}

async fn standings<S: PubStore>(
    State(p): State<Arc<Public<S>>>,
    net: NetKey,
    Path(id): Path<String>,
    RawQuery(raw): RawQuery,
) -> Response {
    p.answer(
        Endpoint::Standings,
        p.standings_reply(net, &id, raw.as_deref()),
    )
}

async fn player<S: PubStore>(
    State(p): State<Arc<Public<S>>>,
    net: NetKey,
    Path((id, user)): Path<(String, String)>,
    RawQuery(raw): RawQuery,
) -> Response {
    p.answer(
        Endpoint::Player,
        p.player_reply(net, &id, &user, raw.as_deref()),
    )
}

/// The answer to a path under no route: a plain 404.
pub async fn not_found() -> Response {
    let mut response = (StatusCode::NOT_FOUND, "not found").into_response();
    response.headers_mut().insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    response
}

// ---- rendering ------------------------------------------------------------------------

#[derive(Serialize)]
struct SideJson<'a> {
    u: String,
    name: &'a str,
    r: i16,
}

#[derive(Serialize)]
struct LiveGameJson<'a> {
    id: String,
    w: SideJson<'a>,
    b: SideJson<'a>,
    /// Initial time and increment in centiseconds.
    init: u32,
    inc: u32,
    ply: u32,
    last_move_age_ms: u64,
}

#[derive(Serialize)]
struct LiveJson<'a> {
    updated_ms: u64,
    games: Vec<LiveGameJson<'a>>,
}

/// Rated live games, the `limit` with the highest average rating (then the lower id) first.
fn render_live(snapshots: &[Arc<[LiveRow]>], limit: usize, now_ms: u64) -> Option<Bytes> {
    let mut rows: Vec<&LiveRow> = snapshots
        .iter()
        .flat_map(|rows| rows.iter())
        .filter(|r| r.rated)
        .collect();
    let order = |a: &&LiveRow, b: &&LiveRow| {
        let sum = |r: &LiveRow| i32::from(r.white_rating) + i32::from(r.black_rating);
        sum(b).cmp(&sum(a)).then(a.id.cmp(&b.id))
    };
    if rows.len() > limit {
        rows.select_nth_unstable_by(limit, order);
        rows.truncate(limit);
    }
    rows.sort_unstable_by(order);
    encode(&LiveJson {
        updated_ms: now_ms,
        games: rows
            .iter()
            .map(|r| LiveGameJson {
                id: GameId::new(r.id).map(GameId::to_base62).unwrap_or_default(),
                w: SideJson {
                    u: r.white.to_string(),
                    name: &r.white_name,
                    r: r.white_rating,
                },
                b: SideJson {
                    u: r.black.to_string(),
                    name: &r.black_name,
                    r: r.black_rating,
                },
                init: r.initial_cs,
                inc: r.increment_cs,
                ply: r.ply,
                last_move_age_ms: now_ms.saturating_sub(r.last_move_unix_ms),
            })
            .collect(),
    })
}

#[derive(Serialize)]
struct PubGameJson<'a> {
    #[serde(flatten)]
    game: crate::rest::GameJson,
    /// Display names; the user id when none is stored.
    wn: Cow<'a, str>,
    bn: Cow<'a, str>,
}

#[derive(Serialize)]
struct BoardRowJson<'a> {
    rank: u32,
    u: String,
    name: Cow<'a, str>,
    r: i16,
    rd: u16,
    games: u32,
}

#[derive(Serialize)]
struct BoardJson<'a> {
    perf: &'static str,
    updated_ms: u64,
    min_games: u32,
    players: Vec<BoardRowJson<'a>>,
}

fn board_row(row: &LeaderRow) -> BoardRowJson<'_> {
    let rating: &Rating = &row.rating;
    BoardRowJson {
        rank: row.rank,
        u: row.user.to_string(),
        name: row
            .name
            .as_deref()
            .map_or_else(|| Cow::Owned(row.user.to_string()), Cow::Borrowed),
        r: rating.display(),
        rd: rating.rd_display(),
        games: rating.nb,
    }
}

fn render_board(perf: Perf, min_games: u32, rows: &[LeaderRow], now_ms: u64) -> Option<Bytes> {
    encode(&BoardJson {
        perf: perf.name(),
        updated_ms: now_ms,
        min_games,
        players: rows.iter().map(board_row).collect(),
    })
}

/// The leaderboard refresh task: every `pub.lb_refresh_s`, one query per perf, each under its
/// own permit. A failed query keeps the previous board.
async fn refresh_boards<S: PubStore>(
    public: &Public<S>,
    gate: &StoreGate<S>,
    mut stop: watch::Receiver<bool>,
) {
    let every = Duration::from_secs(public.cfg.lb_refresh_s);
    loop {
        for (index, perf) in Perf::ALL.into_iter().enumerate() {
            let read = async {
                let permit = gate.permit().await?;
                let now = unix_ms();
                let q = public.board.query(perf, BOARD_SIZE, now);
                gate.leaderboard(&permit, &q).await.map(|rows| (rows, now))
            };
            let result = tokio::select! {
                biased;
                _ = stop.wait_for(|s| *s) => return,
                result = read => result,
            };
            match result {
                Ok((rows, now)) => {
                    if let Some(body) = render_board(perf, public.board.min_games, &rows, now) {
                        public.boards[index].store(Some(Arc::new(body)));
                        metrics::inc(&public.metrics.leaderboard_refreshes_total);
                    }
                }
                Err(error) => {
                    metrics::inc(&public.metrics.refresh_failures_total);
                    tracing::warn!(%error, perf = perf.name(), "leaderboard refresh failed; keeping the last one");
                }
            }
        }
        tokio::select! {
            biased;
            _ = stop.wait_for(|s| *s) => return,
            () = sleep(every) => {}
        }
    }
}

/// A store double for the public API and the season folds: fixed content, a count of the
/// calls, and a switch that holds every read until it is opened.
#[cfg(test)]
pub(crate) mod fake {
    use std::collections::HashMap;
    use std::sync::Mutex;
    use std::sync::atomic::{AtomicU64, Ordering};

    use arena_core::codec::{CreateRec, Outcome, Status};
    use arena_core::season::SeasonRow;
    use arena_store::{
        ArchivedGame, GameSummary, LeaderRow, LeaderboardQuery, RatingOutcome, StoreError,
    };
    use tokio::sync::watch;

    use super::PubStore;

    pub struct FakeStore {
        pub games: HashMap<u64, ArchivedGame>,
        pub names: HashMap<u64, String>,
        pub board: Vec<LeaderRow>,
        pub rows: Mutex<Vec<SeasonRow>>,
        pub calls: AtomicU64,
        open: watch::Receiver<bool>,
    }

    impl FakeStore {
        /// A store whose reads wait until the returned sender sends `true`.
        pub fn held() -> (Self, watch::Sender<bool>) {
            let (tx, rx) = watch::channel(false);
            (
                Self {
                    games: HashMap::new(),
                    names: HashMap::new(),
                    board: Vec::new(),
                    rows: Mutex::new(Vec::new()),
                    calls: AtomicU64::new(0),
                    open: rx,
                },
                tx,
            )
        }

        pub fn open() -> Self {
            let (store, tx) = Self::held();
            tx.send_replace(true);
            store
        }

        pub fn calls(&self) -> u64 {
            self.calls.load(Ordering::Relaxed)
        }

        async fn enter(&self) {
            self.calls.fetch_add(1, Ordering::Relaxed);
            let _ = self.open.clone().wait_for(|open| *open).await;
        }
    }

    pub fn archived(id: u64, rated: bool) -> ArchivedGame {
        ArchivedGame {
            summary: GameSummary {
                header: CreateRec {
                    game_id: id,
                    white: 11,
                    black: 22,
                    initial_cs: 18_000,
                    increment_cs: 200,
                    rated,
                    perf: 3,
                    start_ms: 1_000,
                    flags: 0,
                    source_id: 0,
                },
                status: Status::Resign,
                outcome: Outcome::White,
                end_ms: 2_000,
                plies: 2,
                rating: RatingOutcome::Unrated,
                feed_seq: 1,
            },
            moves: vec![12 | (28 << 6), 52 | (36 << 6)],
            clk_cs: vec![18_000, 17_900],
        }
    }

    impl PubStore for FakeStore {
        async fn game(&self, id: u64) -> Result<Option<ArchivedGame>, StoreError> {
            self.enter().await;
            Ok(self.games.get(&id).cloned())
        }

        async fn names(&self, users: &[u64]) -> Result<HashMap<u64, String>, StoreError> {
            self.enter().await;
            Ok(users
                .iter()
                .filter_map(|u| self.names.get(u).map(|n| (*u, n.clone())))
                .collect())
        }

        async fn leaderboard(&self, _q: &LeaderboardQuery) -> Result<Vec<LeaderRow>, StoreError> {
            self.enter().await;
            Ok(self.board.clone())
        }

        async fn season_rows(
            &self,
            after_seq: u64,
            limit: u32,
        ) -> Result<Vec<SeasonRow>, StoreError> {
            self.enter().await;
            Ok(self
                .rows
                .lock()
                .unwrap()
                .iter()
                .filter(|r| r.feed_seq > after_seq)
                .take(limit as usize)
                .copied()
                .collect())
        }

        async fn season_cursor(&self, _start_ms: u64) -> Result<u64, StoreError> {
            self.enter().await;
            Ok(0)
        }
    }
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeSet;

    use arena_core::codec::Outcome;
    use axum::http::Request;
    use hyper::service::Service as _;
    use hyper_util::service::TowerToHyperService;
    use serde_json::{Value, json};

    use super::fake::{FakeStore, archived};
    use super::*;

    fn cfg() -> PubSection {
        PubSection {
            rate_per_s: 1_000_000,
            rate_burst: 1_000_000,
            global_rate_per_s: 1_000_000,
            ..PubSection::default()
        }
    }

    fn rules(id: &str, end_ms: u64) -> SeasonRules {
        SeasonRules {
            id: id.to_owned(),
            name: "Mùa 1".to_owned(),
            perf: Perf::Blitz.code(),
            start_ms: 0,
            end_ms,
            min_games: 1,
            min_opponents: 1,
            max_rd: 500,
            active_days: 3_650,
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
            // An hour ago: recent enough to be active.
            start_ms: unix_ms() - 3_600_000 + 1_000 * seq,
            end_ms: unix_ms() - 3_600_000 + 1_000 * seq + 500,
            outcome: Outcome::White,
        }
    }

    struct Fixture {
        public: Arc<Public<FakeStore>>,
        router: Router,
        store: Arc<FakeStore>,
        _stop: watch::Sender<bool>,
    }

    fn fixture(cfg: PubSection, seasons: Vec<SeasonRules>, store: FakeStore) -> Fixture {
        let store = Arc::new(store);
        let (stop, stopped) = watch::channel(false);
        let (public, _tasks) = start(
            PublicParams {
                cfg,
                seasons,
                shards: vec![Shared::new()],
                store: Some(Arc::clone(&store)),
                backlog: Arc::new(ArchiveBacklog::new(Vec::new())),
            },
            &Supervisor::detached(),
            &stopped,
        );
        Fixture {
            router: router(Arc::clone(&public)),
            public,
            store,
            _stop: stop,
        }
    }

    async fn call(
        router: &Router,
        method: Method,
        uri: &str,
        net: u64,
    ) -> (StatusCode, HeaderMap, Bytes) {
        let mut req = Request::builder()
            .method(method)
            .uri(uri)
            .body(Body::empty())
            .unwrap();
        req.extensions_mut().insert(NetKey(net));
        let Ok(response) = TowerToHyperService::new(router.clone()).call(req).await;
        let (parts, body) = response.into_parts();
        let body = axum::body::to_bytes(body, 1 << 22).await.unwrap();
        (parts.status, parts.headers, body)
    }

    async fn get(router: &Router, uri: &str) -> (StatusCode, HeaderMap, Value) {
        let (status, headers, body) = call(router, Method::GET, uri, 1).await;
        (
            status,
            headers,
            serde_json::from_slice(&body).unwrap_or(Value::Null),
        )
    }

    async fn until_ok(router: &Router, uri: &str) -> Value {
        for _ in 0..500 {
            let (status, _, body) = get(router, uri).await;
            if status == StatusCode::OK {
                return body;
            }
            sleep(Duration::from_millis(10)).await;
        }
        panic!("{uri} never answered 200");
    }

    use axum::http::{HeaderMap, Method};

    #[test]
    fn the_lru_is_bounded_and_evicts_the_least_recently_used() {
        let mut lru = Lru::new(3);
        for key in 1..=3 {
            lru.insert(key, key * 10);
        }
        assert_eq!(lru.get(1), Some(10), "1 is now the most recent");
        lru.insert(4, 40);
        assert_eq!(lru.len(), 3);
        assert_eq!(lru.get(2), None, "2 was the least recently used");
        assert_eq!(
            (lru.get(1), lru.get(3), lru.get(4)),
            (Some(10), Some(30), Some(40))
        );
        lru.insert(3, 31);
        assert_eq!(
            (lru.len(), lru.get(3)),
            (3, Some(31)),
            "a replacement does not grow it"
        );
        lru.remove(3);
        assert_eq!((lru.len(), lru.get(3)), (2, None));
        let mut big = Lru::new(2_048);
        for key in 0..10_000 {
            big.insert(key, ());
        }
        assert_eq!((big.map.len(), big.order.len()), (2_048, 2_048));
    }

    #[test]
    fn a_missing_game_is_remembered_for_its_ttl_only() {
        let mut cache = GameCache { lru: Lru::new(4) };
        let now = Instant::now();
        cache.put(7, Cached::Missing(now + MISSING_TTL));
        assert!(matches!(cache.get(7, now), Some(Cached::Missing(_))));
        assert!(cache.get(7, now + MISSING_TTL).is_none(), "expired");
        assert_eq!(cache.lru.len(), 0, "and dropped");
        cache.put(8, Cached::Game(Bytes::from_static(b"{}")));
        assert!(matches!(
            cache.get(8, now + Duration::from_secs(3_600)),
            Some(Cached::Game(_))
        ));
    }

    #[test]
    fn the_limiter_refuses_a_network_over_its_rate_then_everyone_over_the_global_one() {
        let limiter = Limiter::new(&PubSection {
            rate_per_s: 10,
            rate_burst: 40,
            global_rate_per_s: 100,
            ..PubSection::default()
        });
        for _ in 0..40 {
            assert_eq!(limiter.check(1, 0), Ok(()));
        }
        assert_eq!(
            limiter.check(1, 0),
            Err(Limited::Network),
            "the 41st in a burst"
        );
        assert_eq!(limiter.check(1, 100), Ok(()), "one token per 100 ms");
        // The global bucket: 100 at once and 100 a second; 41 are spent, 10 came back.
        let mut admitted = 0;
        for net in 2..1_000 {
            match limiter.check(net, 100) {
                Ok(()) => admitted += 1,
                Err(why) => {
                    assert_eq!(why, Limited::Global);
                    break;
                }
            }
        }
        assert_eq!(admitted, 69);
        assert_eq!(limiter.check(5_000, 100), Err(Limited::Global));
        assert_eq!(
            limiter.check(5_000, 200),
            Ok(()),
            "the global bucket refills"
        );
    }

    #[test]
    fn failing_store_reads_are_counted_and_logged_at_most_once_per_interval() {
        let m = PubMetrics::default();
        let busy = StoreError::Busy { retries: 0 };
        assert_eq!(
            m.store_failed(&busy).status,
            StatusCode::SERVICE_UNAVAILABLE
        );
        let first = lock(&m.store_error_logged).expect("the first failure is logged");
        for _ in 0..5 {
            m.store_failed(&StoreError::Corrupt("x"));
        }
        assert_eq!(metrics::get(&m.store_errors_total), 6);
        assert_eq!(
            *lock(&m.store_error_logged),
            Some(first),
            "no second line within the interval"
        );
        *lock(&m.store_error_logged) = first.checked_sub(STORE_ERROR_LOG_EVERY);
        m.store_failed(&busy);
        assert!(
            lock(&m.store_error_logged).is_some_and(|at| at > first),
            "logged again"
        );
    }

    #[test]
    fn the_network_map_is_bounded_and_pruned() {
        let limiter = Limiter::new(&PubSection {
            rate_per_s: 1,
            rate_burst: 1,
            global_rate_per_s: 1_000_000,
            ..PubSection::default()
        });
        let share = MAX_NETWORKS / LIMIT_SHARDS;
        // Networks of one shard, each having spent its only token (not idle).
        let nets: Vec<u64> = (0..=share as u64)
            .map(|n| n * LIMIT_SHARDS as u64)
            .collect();
        for &net in &nets[..share] {
            assert_eq!(limiter.check(net, 0), Ok(()));
        }
        assert_eq!(limiter.tracked(), share);
        assert_eq!(
            limiter.check(nets[share], 0),
            Ok(()),
            "the map is full: the overflow bucket answers"
        );
        assert_eq!(
            limiter.check(nets[share] + LIMIT_SHARDS as u64, 0),
            Err(Limited::Network),
            "every overflowing network shares that one bucket"
        );
        assert_eq!(limiter.tracked(), share);
        // Once the buckets are full again they are dropped to make room.
        assert_eq!(limiter.check(nets[share], 1_000), Ok(()));
        assert_eq!(limiter.tracked(), 1);
        std::thread::sleep(Duration::from_millis(5));
        limiter.prune();
        assert!(limiter.tracked() <= 1);
    }

    #[tokio::test]
    async fn rate_limited_answers_are_429_or_503_with_retry_after() {
        let f = fixture(
            PubSection {
                rate_per_s: 1,
                rate_burst: 2,
                global_rate_per_s: 5,
                ..PubSection::default()
            },
            Vec::new(),
            FakeStore::open(),
        );
        for _ in 0..2 {
            assert_eq!(
                call(&f.router, Method::GET, "/pub/v1/live", 7).await.0,
                StatusCode::OK
            );
        }
        let (status, headers, body) = call(&f.router, Method::GET, "/pub/v1/live", 7).await;
        assert_eq!(status, StatusCode::TOO_MANY_REQUESTS);
        assert_eq!(headers[header::RETRY_AFTER], "1");
        assert_eq!(
            serde_json::from_slice::<Value>(&body).unwrap()["code"],
            "rate-limited"
        );
        let mut statuses = Vec::new();
        for net in 100..110 {
            statuses.push(call(&f.router, Method::GET, "/pub/v1/live", net).await.0);
        }
        assert!(
            statuses.contains(&StatusCode::SERVICE_UNAVAILABLE),
            "{statuses:?}"
        );
        let m = f.public.metrics();
        assert_eq!(metrics::get(&m.rate_limited_total), 1);
        assert!(metrics::get(&m.overloaded_total) >= 1);
    }

    #[tokio::test]
    async fn cached_endpoints_read_the_store_zero_times_per_request() {
        let mut store = FakeStore::open();
        store.games.insert(42, archived(42, true));
        store.names.insert(11, "An".to_owned());
        store.board = vec![LeaderRow {
            rank: 1,
            user: 11,
            name: Some("An".to_owned()),
            rating: Rating::initial(),
        }];
        store.rows.lock().unwrap().push(row(1, 11, 22));
        let f = fixture(cfg(), vec![rules("s1", u64::MAX / 4)], store);
        let gid = GameId::new(42).unwrap().to_base62();
        let game_uri = format!("/pub/v1/games/{gid}");
        // Warm every cache once: the refresh and fold tasks read, the first game request reads.
        until_ok(&f.router, "/pub/v1/leaderboard/blitz").await;
        for perf in ["ultrabullet", "bullet", "rapid", "classical"] {
            until_ok(&f.router, &format!("/pub/v1/leaderboard/{perf}")).await;
        }
        until_ok(&f.router, "/pub/v1/seasons/s1/standings").await;
        assert_eq!(get(&f.router, &game_uri).await.0, StatusCode::OK);
        let reads = metrics::get(&f.public.metrics().store_reads_total);
        let calls = f.store.calls();
        assert!(reads >= 1 && reads == calls, "every store call is counted");
        for _ in 0..200 {
            for uri in [
                "/pub/v1/live",
                "/pub/v1/leaderboard/blitz",
                "/pub/v1/leaderboard/3",
                game_uri.as_str(),
                "/pub/v1/seasons",
                "/pub/v1/seasons/s1/standings?limit=500",
                "/pub/v1/seasons/s1/players/11",
            ] {
                let (status, headers, _) = call(&f.router, Method::GET, uri, 1).await;
                assert_eq!(status, StatusCode::OK, "{uri}");
                assert_eq!(headers[header::ACCESS_CONTROL_ALLOW_ORIGIN], "*");
                assert!(!headers.contains_key(header::ACCESS_CONTROL_ALLOW_CREDENTIALS));
            }
        }
        assert_eq!(
            metrics::get(&f.public.metrics().store_reads_total),
            reads,
            "1400 requests, no store read"
        );
        assert_eq!(f.store.calls(), calls);
        assert!(
            metrics::get(&f.public.metrics().live_renders_total) <= 3,
            "at most once a second"
        );
        assert!(metrics::get(&f.public.metrics().game_cache_hits_total) >= 200);
    }

    #[tokio::test]
    async fn rated_archived_games_are_served_and_others_are_cached_404s() {
        let mut store = FakeStore::open();
        store.games.insert(42, archived(42, true));
        store.games.insert(43, archived(43, false));
        store.names.insert(11, "Nguyễn An".to_owned());
        let f = fixture(cfg(), Vec::new(), store);
        let uri = |id: u64| format!("/pub/v1/games/{}", GameId::new(id).unwrap().to_base62());

        let (status, headers, body) = get(&f.router, &uri(42)).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(headers[header::CACHE_CONTROL], CACHE_GAME);
        assert_eq!(headers[header::CONTENT_TYPE], JSON);
        assert_eq!(
            (body["wn"].clone(), body["bn"].clone()),
            (json!("Nguyễn An"), json!("22"))
        );
        assert_eq!(
            (body["w"].clone(), body["rated"].clone()),
            (json!("11"), json!(true))
        );
        assert_eq!(body["moves"], "e2e4 e7e5");
        assert_eq!(body["clk"], json!([18_000, 17_900]));
        assert_eq!(f.store.calls(), 2, "the game and its names");

        for id in [43, 44] {
            let before = f.store.calls();
            let (status, headers, body) = get(&f.router, &uri(id)).await;
            assert_eq!(status, StatusCode::NOT_FOUND, "{id}: unrated or unknown");
            assert_eq!(body["code"], "not-found");
            assert_eq!(headers[header::CACHE_CONTROL], CACHE_MISSING);
            assert_eq!(f.store.calls(), before + 1);
            for _ in 0..50 {
                assert_eq!(get(&f.router, &uri(id)).await.0, StatusCode::NOT_FOUND);
            }
            assert_eq!(f.store.calls(), before + 1, "the 404 is cached");
        }
        assert_eq!(f.public.cached_games(), 3);
    }

    #[tokio::test]
    async fn the_game_cache_holds_at_most_its_size() {
        let mut store = FakeStore::open();
        for id in 1..=20 {
            store.games.insert(id, archived(id, true));
        }
        let f = fixture(
            PubSection {
                game_cache: 8,
                ..cfg()
            },
            Vec::new(),
            store,
        );
        for id in 1..=20u64 {
            let uri = format!("/pub/v1/games/{}", GameId::new(id).unwrap().to_base62());
            assert_eq!(get(&f.router, &uri).await.0, StatusCode::OK);
        }
        assert_eq!(f.public.cached_games(), 8);
    }

    #[tokio::test]
    async fn a_miss_without_a_store_permit_is_busy() {
        let mut store = FakeStore::open();
        store.games.insert(42, archived(42, true));
        let f = fixture(cfg(), Vec::new(), store);
        let gate = f.public.gate.as_ref().unwrap();
        let held = gate.permit().await.unwrap();
        let started = Instant::now();
        let (status, headers, body) = get(
            &f.router,
            &format!("/pub/v1/games/{}", GameId::new(42).unwrap().to_base62()),
        )
        .await;
        assert_eq!(
            (status, body["code"].clone()),
            (StatusCode::SERVICE_UNAVAILABLE, json!("busy"))
        );
        assert_eq!(headers[header::RETRY_AFTER], "1");
        assert!(started.elapsed() >= PERMIT_WAIT);
        assert_eq!(metrics::get(&f.public.metrics().busy_total), 1);
        drop(held);
    }

    #[tokio::test]
    async fn paths_and_queries_are_validated_like_the_admin_api() {
        let f = fixture(cfg(), vec![rules("s1", u64::MAX / 4)], FakeStore::open());
        until_ok(&f.router, "/pub/v1/seasons/s1/standings").await;
        for (uri, status, code) in [
            ("/pub/v1/live?x=1", StatusCode::BAD_REQUEST, "bad-query"),
            ("/pub/v1/live?limit=5", StatusCode::BAD_REQUEST, "bad-query"),
            ("/pub/v1/games/0000000", StatusCode::BAD_REQUEST, "bad-id"),
            (
                "/pub/v1/games/0000000%21",
                StatusCode::BAD_REQUEST,
                "bad-id",
            ),
            (
                "/pub/v1/games/0000000a.pgn",
                StatusCode::BAD_REQUEST,
                "bad-id",
            ),
            (
                "/pub/v1/leaderboard/chess960",
                StatusCode::BAD_REQUEST,
                "bad-perf",
            ),
            ("/pub/v1/leaderboard/9", StatusCode::BAD_REQUEST, "bad-perf"),
            (
                "/pub/v1/leaderboard/blitz?limit=5",
                StatusCode::BAD_REQUEST,
                "bad-query",
            ),
            (
                "/pub/v1/seasons?all=1",
                StatusCode::BAD_REQUEST,
                "bad-query",
            ),
            (
                "/pub/v1/seasons/s%201/standings",
                StatusCode::BAD_REQUEST,
                "bad-season",
            ),
            (
                "/pub/v1/seasons/nope/standings",
                StatusCode::NOT_FOUND,
                "not-found",
            ),
            (
                "/pub/v1/seasons/s1/standings?limit=0",
                StatusCode::BAD_REQUEST,
                "bad-limit",
            ),
            (
                "/pub/v1/seasons/s1/standings?limit=501",
                StatusCode::BAD_REQUEST,
                "bad-limit",
            ),
            (
                "/pub/v1/seasons/s1/standings?limit=5&limit=6",
                StatusCode::BAD_REQUEST,
                "bad-query",
            ),
            (
                "/pub/v1/seasons/s1/standings?after=1",
                StatusCode::BAD_REQUEST,
                "bad-query",
            ),
            (
                "/pub/v1/seasons/s1/players/007",
                StatusCode::BAD_REQUEST,
                "bad-user",
            ),
            (
                "/pub/v1/seasons/s1/players/9007199254740992",
                StatusCode::BAD_REQUEST,
                "bad-user",
            ),
            (
                "/pub/v1/seasons/s1/players/5",
                StatusCode::NOT_FOUND,
                "not-found",
            ),
        ] {
            let (got, headers, body) = get(&f.router, uri).await;
            assert_eq!((got, body["code"].as_str()), (status, Some(code)), "{uri}");
            assert_eq!(headers[header::ACCESS_CONTROL_ALLOW_ORIGIN], "*", "{uri}");
            assert!(body["message"].is_string());
        }
        for method in [Method::POST, Method::PUT, Method::DELETE, Method::OPTIONS] {
            let (status, _, _) = call(&f.router, method.clone(), "/pub/v1/live", 1).await;
            assert_eq!(status, StatusCode::METHOD_NOT_ALLOWED, "{method}");
        }
        let (status, _, body) = call(&f.router, Method::HEAD, "/pub/v1/live", 1).await;
        assert_eq!(
            (status, body.len()),
            (StatusCode::OK, 0),
            "HEAD has no body"
        );
    }

    #[tokio::test]
    async fn season_endpoints_are_warming_until_the_fold_caught_up() {
        let (store, open) = FakeStore::held();
        store
            .rows
            .lock()
            .unwrap()
            .extend([row(1, 11, 22), row(2, 22, 33)]);
        let f = fixture(cfg(), vec![rules("s1", u64::MAX / 4)], store);
        for uri in [
            "/pub/v1/seasons/s1/standings",
            "/pub/v1/seasons/s1/players/11",
        ] {
            let (status, headers, body) = get(&f.router, uri).await;
            assert_eq!(
                (status, body["code"].clone()),
                (StatusCode::SERVICE_UNAVAILABLE, json!("warming"))
            );
            assert_eq!(headers[header::RETRY_AFTER], "5");
        }
        let (status, _, list) = get(&f.router, "/pub/v1/seasons").await;
        assert_eq!(status, StatusCode::OK, "the list needs no fold");
        assert_eq!(list["seasons"][0]["id"], "s1");
        assert_eq!(list["seasons"][0]["perf"], "blitz");
        open.send_replace(true);
        let body = until_ok(&f.router, "/pub/v1/seasons/s1/standings?limit=1").await;
        assert_eq!(body["season"]["id"], "s1");
        assert_eq!(body["rules"]["min_games"], 1);
        assert_eq!(body["final"], false);
        assert_eq!(
            body["eligible"].as_array().unwrap().len(),
            1,
            "limit: {body}"
        );
        assert_eq!(body["eligible"][0]["rank"], 1);
        assert!(
            body["progress"].as_array().unwrap().is_empty(),
            "everyone is ranked"
        );
        let all = until_ok(&f.router, "/pub/v1/seasons/s1/standings").await;
        let users: Vec<&str> = all["eligible"]
            .as_array()
            .unwrap()
            .iter()
            .map(|e| e["u"].as_str().unwrap())
            .collect();
        assert_eq!(users.len(), 3);
        let player = until_ok(&f.router, "/pub/v1/seasons/s1/players/22").await;
        assert_eq!(
            (player["u"].clone(), player["games"].clone()),
            (json!("22"), json!(2))
        );
        assert_eq!(player["name"], "22", "no stored name: the id");
    }

    #[test]
    fn live_lists_rated_games_by_average_rating_up_to_the_limit() {
        let live = |id: u64, w: i16, b: i16, rated: bool| LiveRow {
            id,
            white: id * 2,
            black: id * 2 + 1,
            white_name: format!("w{id}").into(),
            black_name: "Bé \"B\"".into(),
            white_rating: w,
            black_rating: b,
            initial_cs: 18_000,
            increment_cs: 0,
            rated,
            ply: 3,
            last_move_unix_ms: 1_000,
        };
        let shards: Vec<Arc<[LiveRow]>> = vec![
            Arc::from(vec![live(1, 1500, 1500, true), live(2, 2500, 2500, false)]),
            Arc::from(vec![live(3, 1800, 1600, true), live(4, 1400, 1400, true)]),
            Arc::from(Vec::new()),
            Arc::from(vec![live(5, 1700, 1700, true)]),
        ];
        let body: Value = serde_json::from_slice(&render_live(&shards, 3, 4_000).unwrap()).unwrap();
        let ids: Vec<&str> = body["games"]
            .as_array()
            .unwrap()
            .iter()
            .map(|g| g["id"].as_str().unwrap())
            .collect();
        let base62 = |id: u64| GameId::new(id).unwrap().to_base62();
        assert_eq!(
            ids,
            [base62(3), base62(5), base62(1)],
            "unrated 2 is not listed"
        );
        let first = &body["games"][0];
        assert_eq!(first["w"], json!({"u": "6", "name": "w3", "r": 1800}));
        assert_eq!(first["b"]["name"], "Bé \"B\"");
        assert_eq!(
            (first["init"].clone(), first["ply"].clone()),
            (json!(18_000), json!(3))
        );
        assert_eq!(first["last_move_age_ms"], 3_000);
        assert_eq!(body["updated_ms"], 4_000);
        let all: Value = serde_json::from_slice(&render_live(&shards, 100, 0).unwrap()).unwrap();
        assert_eq!(all["games"].as_array().unwrap().len(), 4);
    }
}
