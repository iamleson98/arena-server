//! The read API and the revocation routes of the portal, served on the admin listener under
//! `/api/v1/` (`docs/PROTOCOL.md` §6). Plain HTTP: the listener is meant to be reached over
//! loopback, a private network or a TLS-terminating proxy of the owner's.
//!
//! * **Authentication.** `Authorization: Bearer <key>`; the key is a file of at least 32
//!   characters read at start. Both strings are keyed-hashed (HMAC-SHA256 under a per-process
//!   random key) and the digests compared with the MAC's constant-time `verify_slice`, so
//!   neither the content nor the length of the key leaks. Failed attempts are throttled by their
//!   own bucket; authenticated requests by another.
//! * **Bounded reads.** A semaphore with the reader pool's size bounds the queries in flight; a
//!   request that cannot get a permit within a second is `503 busy`.
//! * **Only committed games.** Every read goes through `arena_store::Reader`, which sees
//!   committed rows only: a game id is never served before its `Create` and, for results, its
//!   archive transaction are durable (a live game is a `404`). A game that was quarantined
//!   (`D-31`: it can never be stored) is absent from the archive, the feed and the PGN.
//! * **Live games** (`/live/games`) come from the shards' own snapshots (`Shared::live`), not
//!   from the store: no read, no permit, a pointer clone per shard and a merge.
//! * **Leaderboards** (`/leaderboard/{perf}`) are read on request with the public filters
//!   (`[pub]`); **season standings** (`/seasons/{id}/standings`) come from the season fold's
//!   snapshot (`crate::season_task`), unranked players included with what they miss.
//! * **Bans** (`/revoke`) take effect in memory at once (the deny list, sockets closed) and are
//!   then stored through the journal driver's writer (D-63); the answer comes after the commit.
//! * **Errors** are `{"code","message"}` JSON with a matching status; no internal detail.

use std::sync::Arc;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use arena_core::codec::{Outcome, Status};
use arena_core::glicko2::RatingChange;
use arena_core::ids::GameId;
use arena_store::{
    ArchivedGame, BanOp, ErrorClass, GameCursor, GameSummary, MAX_PAGE, RatingOutcome, Reader,
    StoreError,
};
use axum::Router;
use axum::body::Bytes;
use axum::extract::{DefaultBodyLimit, Path, RawQuery, State};
use axum::http::{HeaderMap, HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get, post};
use hmac::{Hmac, KeyInit, Mac};
use rand::RngExt;
use serde::{Deserialize, Serialize};
use sha2::Sha256;
use tokio::sync::{Semaphore, SemaphorePermit, oneshot};
use tokio::time::{timeout, timeout_at};

use crate::auth::AuthError;
use crate::bucket::TokenBucket;
use crate::config::{ApiSection, is_season_id};
use crate::conn::{ConnCtx, unix_ms};
use crate::driver::{BanQueue, BanWrite};
use crate::lobby::{LiveSet, LobbyStats, Perf};
use crate::public::BoardRules;
use crate::season_task::{SeasonBoard, Seasons};
use crate::shard::{LiveRow, Shared};
use crate::wire::{parse_user_id, uci_text};

type HmacSha256 = Hmac<Sha256>;

/// Shortest accepted API key, in characters.
pub const MIN_KEY_CHARS: usize = 32;
/// How long a read waits for one of the reader permits.
const PERMIT_WAIT: Duration = Duration::from_secs(1);
/// Largest request body (the revoke call is a few dozen bytes).
const MAX_BODY: usize = 1024;
/// Default and largest page of a listing.
const DEFAULT_LIMIT: u32 = 50;
/// Default and largest `limit` of the admin season standings (per list).
const DEFAULT_STANDINGS: usize = 500;
const MAX_STANDINGS: usize = 10_000;
/// Failed authentications per second the API tolerates before it answers 429 to them.
const BAD_AUTH_PER_S: u32 = 10;

/// The bearer key of the portal.
pub struct ApiKey {
    key: Vec<u8>,
    /// Keys the comparison digests; random per process.
    nonce: [u8; 32],
}

impl std::fmt::Debug for ApiKey {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("ApiKey(***)")
    }
}

impl ApiKey {
    /// The key is the file's text without surrounding whitespace: at least [`MIN_KEY_CHARS`]
    /// visible ASCII characters.
    pub fn new(text: &str) -> Result<Self, AuthError> {
        let text = text.trim();
        if text.len() < MIN_KEY_CHARS || !text.bytes().all(|b| b.is_ascii_graphic()) {
            return Err(AuthError::Invalid(format!(
                "the API key must be at least {MIN_KEY_CHARS} visible ASCII characters (for example `openssl rand -hex 32`)"
            )));
        }
        Ok(Self {
            key: text.as_bytes().to_vec(),
            nonce: rand::rng().random(),
        })
    }

    /// Reads the key named by `api.key_file`; `None` when the API is not configured.
    pub fn from_config(cfg: &ApiSection) -> Result<Option<Self>, AuthError> {
        let Some(path) = &cfg.key_file else {
            return Ok(None);
        };
        let text = std::fs::read_to_string(path).map_err(|source| AuthError::Read {
            path: path.display().to_string(),
            source,
        })?;
        Self::new(&text).map(Some)
    }

    fn mac(&self, message: &[u8]) -> Option<HmacSha256> {
        let mut mac = HmacSha256::new_from_slice(&self.nonce).ok()?;
        mac.update(message);
        Some(mac)
    }

    /// Constant-time comparison of equal-length digests.
    pub fn matches(&self, presented: &str) -> bool {
        let (Some(presented), Some(expected)) =
            (self.mac(presented.as_bytes()), self.mac(&self.key))
        else {
            return false;
        };
        expected
            .verify_slice(&presented.finalize().into_bytes())
            .is_ok()
    }
}

/// What the API reads and acts on.
pub struct RestDeps {
    pub ctx: Arc<ConnCtx>,
    pub reader: Arc<Reader>,
    pub live: Arc<LiveSet>,
    pub lobby: Arc<LobbyStats>,
    /// Every shard, for the live listing.
    pub shards: Vec<Arc<Shared>>,
    pub key: ApiKey,
    pub cfg: ApiSection,
    /// Reader connections left for the API (`store.readers` minus the archive answer's and the
    /// public API's permits): the default of `api.read_concurrency`.
    pub readers: u32,
    /// The season folds' snapshots.
    pub seasons: Arc<Seasons>,
    /// The leaderboard filters (`[pub]`).
    pub board: BoardRules,
    /// The deny list's way to the store (`Running::bans`).
    pub bans: BanQueue,
}

struct Api {
    ctx: Arc<ConnCtx>,
    reader: Arc<Reader>,
    live: Arc<LiveSet>,
    lobby: Arc<LobbyStats>,
    shards: Vec<Arc<Shared>>,
    key: ApiKey,
    reads: Semaphore,
    seasons: Arc<Seasons>,
    board: BoardRules,
    bans: BanQueue,
    /// Held from a deny-list change in memory until it is queued for the store, so the store
    /// sees the changes in the order the list did.
    ban_order: tokio::sync::Mutex<()>,
    ok: Mutex<TokenBucket>,
    bad: Mutex<TokenBucket>,
    started: Instant,
}

/// The `/api/v1` routes. Merge them into the admin router.
pub fn router(deps: RestDeps) -> Router {
    let permits = if deps.cfg.read_concurrency == 0 {
        deps.readers as usize
    } else {
        deps.cfg.read_concurrency
    };
    let api = Arc::new(Api {
        ctx: deps.ctx,
        reader: deps.reader,
        live: deps.live,
        lobby: deps.lobby,
        shards: deps.shards,
        key: deps.key,
        reads: Semaphore::new(permits.max(1)),
        seasons: deps.seasons,
        board: deps.board,
        bans: deps.bans,
        ban_order: tokio::sync::Mutex::new(()),
        ok: Mutex::new(TokenBucket::new(
            deps.cfg.rate_per_s,
            deps.cfg.rate_burst,
            0,
        )),
        bad: Mutex::new(TokenBucket::new(BAD_AUTH_PER_S, BAD_AUTH_PER_S * 2, 0)),
        started: Instant::now(),
    });
    Router::new()
        .route("/api/v1/games/{id}", get(game))
        .route("/api/v1/users/{user}/games", get(user_games))
        .route("/api/v1/users/{user}/rating/{perf}", get(rating))
        .route("/api/v1/feed", get(feed))
        .route("/api/v1/live", get(live))
        .route("/api/v1/live/games", get(live_games))
        .route("/api/v1/leaderboard/{perf}", get(leaderboard))
        .route("/api/v1/seasons/{id}/standings", get(standings))
        .route("/api/v1/revoke", post(revoke))
        .route("/api/v1/revoke/{user}", delete(unrevoke))
        .layer(DefaultBodyLimit::max(MAX_BODY))
        .with_state(api)
}

// ---- errors ---------------------------------------------------------------------------

#[derive(Debug)]
pub(crate) struct ApiError {
    pub(crate) status: StatusCode,
    pub(crate) code: &'static str,
    pub(crate) message: &'static str,
}

impl ApiError {
    pub(crate) const fn new(status: StatusCode, code: &'static str, message: &'static str) -> Self {
        Self {
            status,
            code,
            message,
        }
    }

    pub(crate) const fn bad(code: &'static str, message: &'static str) -> Self {
        Self::new(StatusCode::BAD_REQUEST, code, message)
    }

    pub(crate) const fn not_found() -> Self {
        Self::new(StatusCode::NOT_FOUND, "not-found", "no such resource")
    }

    pub(crate) fn store(error: &StoreError) -> Self {
        tracing::error!(%error, "API read failed");
        if error.class() == ErrorClass::Retriable {
            Self::new(
                StatusCode::SERVICE_UNAVAILABLE,
                "busy",
                "the store is busy, retry",
            )
        } else {
            Self::new(
                StatusCode::INTERNAL_SERVER_ERROR,
                "internal",
                "internal error",
            )
        }
    }
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        let body = serde_json::json!({ "code": self.code, "message": self.message });
        let mut response = (
            self.status,
            [(header::CONTENT_TYPE, "application/json")],
            body.to_string(),
        )
            .into_response();
        if self.status == StatusCode::UNAUTHORIZED {
            response
                .headers_mut()
                .insert(header::WWW_AUTHENTICATE, HeaderValue::from_static("Bearer"));
        }
        response
    }
}

type ApiResult = Result<Response, ApiError>;

fn json<T: Serialize>(value: &T) -> ApiResult {
    match serde_json::to_vec(value) {
        Ok(body) => Ok(([(header::CONTENT_TYPE, "application/json")], body).into_response()),
        Err(error) => {
            tracing::error!(%error, "API response could not be serialised");
            Err(ApiError::new(
                StatusCode::INTERNAL_SERVER_ERROR,
                "internal",
                "internal error",
            ))
        }
    }
}

// ---- gate -----------------------------------------------------------------------------

impl Api {
    fn now_ms(&self) -> u64 {
        u64::try_from(self.started.elapsed().as_millis()).unwrap_or(u64::MAX)
    }

    fn allow(bucket: &Mutex<TokenBucket>, now_ms: u64) -> bool {
        bucket
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .allow(now_ms)
    }

    /// The bearer key, then the request budget.
    fn authorize(&self, headers: &HeaderMap) -> Result<(), ApiError> {
        let now = self.now_ms();
        let presented = headers
            .get(header::AUTHORIZATION)
            .and_then(|v| v.to_str().ok())
            .and_then(|v| v.strip_prefix("Bearer "));
        if !presented.is_some_and(|token| self.key.matches(token)) {
            return Err(if Self::allow(&self.bad, now) {
                ApiError::new(
                    StatusCode::UNAUTHORIZED,
                    "unauthorized",
                    "missing or wrong API key",
                )
            } else {
                rate_limited()
            });
        }
        if Self::allow(&self.ok, now) {
            Ok(())
        } else {
            Err(rate_limited())
        }
    }

    /// Authorizes a read and takes a reader permit.
    async fn read(&self, headers: &HeaderMap) -> Result<SemaphorePermit<'_>, ApiError> {
        self.authorize(headers)?;
        match timeout(PERMIT_WAIT, self.reads.acquire()).await {
            Ok(Ok(permit)) => Ok(permit),
            _ => Err(ApiError::new(
                StatusCode::SERVICE_UNAVAILABLE,
                "busy",
                "too many reads in flight, retry",
            )),
        }
    }
}

fn rate_limited() -> ApiError {
    ApiError::new(
        StatusCode::TOO_MANY_REQUESTS,
        "rate-limited",
        "too many requests",
    )
}

// ---- parameters -----------------------------------------------------------------------

/// The `key=value` pairs of a query string. Only the listed keys, each at most once, and only
/// values of letters, digits and `. _ : -` (no escapes are ever needed).
pub(crate) fn query<'a>(
    raw: Option<&'a str>,
    allowed: &[&str],
) -> Result<Vec<(&'a str, &'a str)>, ApiError> {
    let bad = || {
        ApiError::bad(
            "bad-query",
            "unknown, repeated or malformed query parameter",
        )
    };
    let mut pairs: Vec<(&str, &str)> = Vec::new();
    for part in raw.unwrap_or_default().split('&').filter(|p| !p.is_empty()) {
        let (key, value) = part.split_once('=').ok_or_else(bad)?;
        let clean = value.len() <= 64
            && value
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b':' | b'-'));
        if !allowed.contains(&key) || pairs.iter().any(|(k, _)| *k == key) || !clean {
            return Err(bad());
        }
        pairs.push((key, value));
    }
    Ok(pairs)
}

pub(crate) fn find<'a>(pairs: &[(&str, &'a str)], key: &str) -> Option<&'a str> {
    pairs.iter().find(|(k, _)| *k == key).map(|(_, v)| *v)
}

pub(crate) fn number(text: &str) -> Option<u64> {
    (!text.is_empty() && text.len() <= 20 && text.bytes().all(|b| b.is_ascii_digit()))
        .then(|| text.parse().ok())
        .flatten()
}

fn limit(pairs: &[(&str, &str)]) -> Result<u32, ApiError> {
    match find(pairs, "limit") {
        None => Ok(DEFAULT_LIMIT),
        Some(text) => number(text)
            .and_then(|n| u32::try_from(n).ok())
            .filter(|n| (1..=MAX_PAGE).contains(n))
            .ok_or(ApiError::bad("bad-limit", "limit must be 1..=200")),
    }
}

pub(crate) fn user_id(text: &str) -> Result<u64, ApiError> {
    parse_user_id(text).ok_or(ApiError::bad(
        "bad-user",
        "a user id is a canonical decimal number in 1..=9007199254740991",
    ))
}

pub(crate) fn game_id(text: &str) -> Result<GameId, ApiError> {
    GameId::parse(text).map_err(|_| ApiError::bad("bad-id", "a game id is 8 base62 characters"))
}

/// A perf by name (`blitz`) or code (`3`).
pub(crate) fn perf_param(text: &str) -> Result<Perf, ApiError> {
    Perf::from_name(text)
        .or_else(|| {
            number(text)
                .and_then(|n| u8::try_from(n).ok())
                .and_then(Perf::from_code)
        })
        .ok_or(ApiError::bad(
            "bad-perf",
            "perf is a name or a code (1..=5)",
        ))
}

/// A season id of a path: the configured alphabet, then the configured seasons.
pub(crate) fn season_param<'a>(
    seasons: &'a Seasons,
    text: &str,
) -> Result<&'a Arc<SeasonBoard>, ApiError> {
    if !is_season_id(text) {
        return Err(ApiError::bad(
            "bad-season",
            "a season id is 1..=64 of A-Z a-z 0-9 _ . -",
        ));
    }
    seasons.get(text).ok_or_else(ApiError::not_found)
}

// ---- JSON shapes ----------------------------------------------------------------------

#[derive(Serialize)]
struct ChangeJson {
    before: i16,
    rd: u16,
    delta: i16,
}

impl From<RatingChange> for ChangeJson {
    fn from(c: RatingChange) -> Self {
        Self {
            before: c.before,
            rd: c.rd_before,
            delta: c.delta,
        }
    }
}

#[derive(Serialize)]
struct RatingJson {
    /// `applied`, `unrated` (casual or no result) or `failed` (the update was refused).
    state: &'static str,
    w: Option<ChangeJson>,
    b: Option<ChangeJson>,
}

#[derive(Serialize)]
struct SummaryJson {
    id: String,
    w: String,
    b: String,
    /// Initial time and increment in centiseconds.
    init: u32,
    inc: u32,
    rated: bool,
    perf: u8,
    perf_name: Option<&'static str>,
    /// The seek or challenge the game came from (per process; 0 for none).
    src: u64,
    start_ms: u64,
    end_ms: u64,
    st: &'static str,
    res: &'static str,
    plies: u32,
    /// Position in `/feed`.
    seq: u64,
    rating: RatingJson,
}

#[derive(Serialize)]
pub(crate) struct GameJson {
    #[serde(flatten)]
    summary: SummaryJson,
    /// UCI moves separated by spaces.
    moves: String,
    /// Clock after each move, centiseconds.
    clk: Vec<u32>,
}

/// The `end` frame's status names (`docs/PROTOCOL.md` §3).
pub(crate) fn status_name(status: Status) -> &'static str {
    match status {
        Status::Created => "created",
        Status::Started => "started",
        Status::Aborted => "aborted",
        Status::Mate => "mate",
        Status::Resign => "resign",
        Status::Stalemate => "stalemate",
        Status::Timeout => "timeout",
        Status::DrawAgreed => "draw",
        Status::Repetition => "repetition",
        Status::Abandoned => "abandon",
        Status::NoStart => "noStart",
        Status::Fifty => "fifty",
        Status::Insufficient => "insufficient",
        Status::OutOfTime => "outoftime",
        Status::VariantEnd => "variantEnd",
    }
}

pub(crate) fn result_token(outcome: Outcome) -> &'static str {
    match outcome {
        Outcome::None => "*",
        Outcome::White => "1-0",
        Outcome::Black => "0-1",
        Outcome::Draw => "1/2-1/2",
    }
}

fn summary_json(s: &GameSummary) -> SummaryJson {
    let h = &s.header;
    let rating = match s.rating {
        RatingOutcome::Unrated => RatingJson {
            state: "unrated",
            w: None,
            b: None,
        },
        RatingOutcome::Failed => RatingJson {
            state: "failed",
            w: None,
            b: None,
        },
        RatingOutcome::Applied([w, b]) => RatingJson {
            state: "applied",
            w: Some(w.into()),
            b: Some(b.into()),
        },
    };
    SummaryJson {
        id: GameId::new(h.game_id)
            .map(GameId::to_base62)
            .unwrap_or_default(),
        w: h.white.to_string(),
        b: h.black.to_string(),
        init: h.initial_cs,
        inc: h.increment_cs,
        rated: h.rated,
        perf: h.perf,
        perf_name: Perf::from_code(h.perf).map(Perf::name),
        src: h.source_id,
        start_ms: h.start_ms,
        end_ms: s.end_ms,
        st: status_name(s.status),
        res: result_token(s.outcome),
        plies: s.plies,
        seq: s.feed_seq,
        rating,
    }
}

pub(crate) fn game_json(game: &ArchivedGame) -> GameJson {
    GameJson {
        summary: summary_json(&game.summary),
        moves: game
            .moves
            .iter()
            .map(|&m| uci_text(m))
            .collect::<Vec<_>>()
            .join(" "),
        clk: game.clk_cs.clone(),
    }
}

// ---- reads ----------------------------------------------------------------------------

/// `GET /api/v1/games/{id}`: the archived game with moves and clocks; `{id}.pgn` is the PGN.
async fn game(
    State(api): State<Arc<Api>>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> ApiResult {
    let _permit = api.read(&headers).await?;
    let (text, pgn) = match id.strip_suffix(".pgn") {
        Some(text) => (text, true),
        None => (id.as_str(), false),
    };
    let gid = game_id(text)?;
    if pgn {
        let pgn = api
            .reader
            .pgn(gid.get())
            .await
            .map_err(|e| ApiError::store(&e))?
            .ok_or_else(ApiError::not_found)?;
        return Ok(([(header::CONTENT_TYPE, "application/x-chess-pgn")], pgn).into_response());
    }
    let game = api
        .reader
        .game(gid.get())
        .await
        .map_err(|e| ApiError::store(&e))?
        .ok_or_else(ApiError::not_found)?;
    json(&game_json(&game))
}

#[derive(Serialize)]
struct PageJson {
    games: Vec<SummaryJson>,
    /// Pass as `after` to continue; absent on the last page.
    #[serde(skip_serializing_if = "Option::is_none")]
    next: Option<String>,
}

fn cursor_text(c: GameCursor) -> String {
    format!(
        "{}.{}",
        c.ended_ms,
        GameId::new(c.game_id)
            .map(GameId::to_base62)
            .unwrap_or_default()
    )
}

fn parse_cursor(text: &str) -> Result<GameCursor, ApiError> {
    let bad = || {
        ApiError::bad(
            "bad-cursor",
            "after is `<end_ms>.<game id>` from a previous page",
        )
    };
    let (ended, id) = text.split_once('.').ok_or_else(bad)?;
    Ok(GameCursor {
        ended_ms: number(ended).ok_or_else(bad)?,
        game_id: GameId::parse(id).map_err(|_| bad())?.get(),
    })
}

/// `GET /api/v1/users/{user}/games?after=&limit=`: newest first.
async fn user_games(
    State(api): State<Arc<Api>>,
    headers: HeaderMap,
    Path(user): Path<String>,
    RawQuery(raw): RawQuery,
) -> ApiResult {
    let _permit = api.read(&headers).await?;
    let user = user_id(&user)?;
    let pairs = query(raw.as_deref(), &["after", "limit"])?;
    let limit = limit(&pairs)?;
    let after = find(&pairs, "after").map(parse_cursor).transpose()?;
    let games = api
        .reader
        .user_games(user, after, limit)
        .await
        .map_err(|e| ApiError::store(&e))?;
    let next = (games.len() == limit as usize)
        .then(|| games.last().map(|g| cursor_text(g.cursor())))
        .flatten();
    json(&PageJson {
        games: games.iter().map(summary_json).collect(),
        next,
    })
}

#[derive(Serialize)]
struct RatingRowJson {
    user: String,
    perf: u8,
    perf_name: &'static str,
    rating: i16,
    rd: u16,
    provisional: bool,
    /// Rated games played in this perf.
    games: u32,
    last_ms: u64,
}

/// `GET /api/v1/users/{user}/rating/{perf}`: `perf` is a name (`blitz`) or a code (`3`).
async fn rating(
    State(api): State<Arc<Api>>,
    headers: HeaderMap,
    Path((user, perf)): Path<(String, String)>,
) -> ApiResult {
    let _permit = api.read(&headers).await?;
    let user = user_id(&user)?;
    let perf = perf_param(&perf)?;
    let row = api
        .reader
        .rating(user, perf.code())
        .await
        .map_err(|e| ApiError::store(&e))?
        .ok_or_else(ApiError::not_found)?;
    json(&RatingRowJson {
        user: user.to_string(),
        perf: perf.code(),
        perf_name: perf.name(),
        rating: row.display(),
        rd: row.rd_display(),
        provisional: row.is_provisional(),
        games: row.nb,
        last_ms: row.last_ms,
    })
}

#[derive(Serialize)]
struct FeedJson<T> {
    /// [`SummaryJson`], or [`GameJson`] with `moves=1`.
    games: Vec<T>,
    /// Pass as `after_seq` to continue (the last `seq` of this page, or the one asked for when
    /// the page is empty).
    next_seq: u64,
}

/// `GET /api/v1/feed?after_seq=&limit=&moves=`: games archived after `after_seq`, in commit
/// order. With `moves=1` each item also carries its moves and clocks (the `games/{id}` shape),
/// read in the same query. A game whose result was quarantined (it can never be stored, D-31)
/// is not in the feed.
async fn feed(
    State(api): State<Arc<Api>>,
    headers: HeaderMap,
    RawQuery(raw): RawQuery,
) -> ApiResult {
    let _permit = api.read(&headers).await?;
    let pairs = query(raw.as_deref(), &["after_seq", "limit", "moves"])?;
    let limit = limit(&pairs)?;
    let after = match find(&pairs, "after_seq") {
        None => 0,
        Some(text) => number(text).ok_or(ApiError::bad("bad-cursor", "after_seq is a number"))?,
    };
    let with_moves = match find(&pairs, "moves") {
        None => false,
        Some("1") => true,
        Some(_) => return Err(ApiError::bad("bad-query", "moves is 1 or absent")),
    };
    if with_moves {
        let games = api
            .reader
            .feed_games(after, limit)
            .await
            .map_err(|e| ApiError::store(&e))?;
        let next_seq = games.last().map_or(after, |g| g.summary.feed_seq);
        return json(&FeedJson {
            games: games.iter().map(game_json).collect(),
            next_seq,
        });
    }
    let games = api
        .reader
        .feed(after, limit)
        .await
        .map_err(|e| ApiError::store(&e))?;
    let next_seq = games.last().map_or(after, |g| g.feed_seq);
    json(&FeedJson {
        games: games.iter().map(summary_json).collect(),
        next_seq,
    })
}

#[derive(Serialize)]
struct LiveJson {
    games: usize,
    sockets: usize,
    seeks: u64,
    pools: u64,
    challenges: u64,
    shedding: bool,
    ready: bool,
}

/// `GET /api/v1/live`: counts only.
async fn live(State(api): State<Arc<Api>>, headers: HeaderMap) -> ApiResult {
    api.authorize(&headers)?;
    let load = |c: &std::sync::atomic::AtomicU64| c.load(std::sync::atomic::Ordering::Relaxed);
    json(&LiveJson {
        games: api.live.games(),
        sockets: api.ctx.registry.len(),
        seeks: load(&api.lobby.seeks),
        pools: load(&api.lobby.pools),
        challenges: load(&api.lobby.challenges),
        shedding: api.ctx.admission.is_shedding_games(),
        ready: api.ctx.admission.is_ready(),
    })
}

#[derive(Serialize)]
struct LiveGameJson {
    id: String,
    w: String,
    b: String,
    /// Initial time and increment in centiseconds.
    init: u32,
    inc: u32,
    rated: bool,
    ply: u32,
    /// Milliseconds since the last move (since the start while there is none), at request time.
    last_move_age_ms: u64,
}

#[derive(Serialize)]
struct LiveGamesJson {
    games: Vec<LiveGameJson>,
    /// The last id of a full page: pass it as `after`. `null` on the last page.
    next: Option<String>,
}

/// The `limit` rows with the smallest ids above `after`, merged from the shards' sorted
/// snapshots (a game lives on exactly one shard).
fn merge_live(snapshots: &[Arc<[LiveRow]>], after: Option<u64>, limit: usize) -> Vec<LiveRow> {
    let mut heads: Vec<&[LiveRow]> = snapshots
        .iter()
        .map(|rows| {
            let from = after.map_or(0, |id| rows.partition_point(|r| r.id <= id));
            &rows[from..]
        })
        .collect();
    let mut page = Vec::with_capacity(limit);
    while page.len() < limit {
        let Some(head) = heads
            .iter_mut()
            .filter(|rows| !rows.is_empty())
            .min_by_key(|rows| rows[0].id)
        else {
            break;
        };
        page.push(head[0].clone());
        *head = &head[1..];
    }
    page
}

/// `GET /api/v1/live/games?limit=&after=`: games in progress, by ascending game id (ordered by
/// creation second only; shards republish on their own 1 s schedules, so a paging walk can miss
/// games started in its last ~2 s: restart from the beginning to refresh), from the shards' snapshots (at most a second old; a game is listed only once its
/// `Create` is committed). `after` is the `next` of the previous page.
async fn live_games(
    State(api): State<Arc<Api>>,
    headers: HeaderMap,
    RawQuery(raw): RawQuery,
) -> ApiResult {
    api.authorize(&headers)?;
    let pairs = query(raw.as_deref(), &["after", "limit"])?;
    let limit = limit(&pairs)?;
    let after = find(&pairs, "after")
        .map(|text| {
            GameId::parse(text)
                .map(GameId::get)
                .map_err(|_| ApiError::bad("bad-cursor", "after is a game id from a previous page"))
        })
        .transpose()?;
    let snapshots: Vec<Arc<[LiveRow]>> = api.shards.iter().map(|s| s.live()).collect();
    let rows = merge_live(&snapshots, after, limit as usize);
    let now = unix_ms();
    let id_text = |id: u64| GameId::new(id).map(GameId::to_base62).unwrap_or_default();
    let next = (rows.len() == limit as usize)
        .then(|| rows.last().map(|r| id_text(r.id)))
        .flatten();
    let mut response = json(&LiveGamesJson {
        games: rows
            .iter()
            .map(|r| LiveGameJson {
                id: id_text(r.id),
                w: r.white.to_string(),
                b: r.black.to_string(),
                init: r.initial_cs,
                inc: r.increment_cs,
                rated: r.rated,
                ply: r.ply,
                last_move_age_ms: now.saturating_sub(r.last_move_unix_ms),
            })
            .collect(),
        next,
    })?;
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("max-age=1"));
    Ok(response)
}

#[derive(Serialize)]
struct BoardRowJson {
    rank: u32,
    u: String,
    /// The last stored name, or the user id when none is stored.
    name: String,
    r: i16,
    rd: u16,
    games: u32,
    last_ms: u64,
}

#[derive(Serialize)]
struct BoardJson {
    perf: &'static str,
    updated_ms: u64,
    min_games: u32,
    max_rd: u16,
    active_days: u32,
    players: Vec<BoardRowJson>,
}

/// `GET /api/v1/leaderboard/{perf}?limit=`: the best ratings that pass the public filters
/// (`pub.lb_*`), read now.
async fn leaderboard(
    State(api): State<Arc<Api>>,
    headers: HeaderMap,
    Path(perf): Path<String>,
    RawQuery(raw): RawQuery,
) -> ApiResult {
    let _permit = api.read(&headers).await?;
    let perf = perf_param(&perf)?;
    let pairs = query(raw.as_deref(), &["limit"])?;
    let limit = limit(&pairs)?;
    let now = unix_ms();
    let rows = api
        .reader
        .leaderboard(&api.board.query(perf, limit, now))
        .await
        .map_err(|e| ApiError::store(&e))?;
    json(&BoardJson {
        perf: perf.name(),
        updated_ms: now,
        min_games: api.board.min_games,
        max_rd: api.board.max_rd,
        active_days: api.board.active_days,
        players: rows
            .into_iter()
            .map(|row| BoardRowJson {
                rank: row.rank,
                u: row.user.to_string(),
                name: row.name.unwrap_or_else(|| row.user.to_string()),
                r: row.rating.display(),
                rd: row.rating.rd_display(),
                games: row.rating.nb,
                last_ms: row.rating.last_ms,
            })
            .collect(),
    })
}

/// `GET /api/v1/seasons/{id}/standings?limit=`: the season fold's snapshot, the first `limit`
/// (default 500, at most 10000) ranked and unranked players, the unranked ones with what they
/// miss (`games`, `opponents`, `rd`, `inactive`). `503 warming` until the fold caught up.
async fn standings(
    State(api): State<Arc<Api>>,
    headers: HeaderMap,
    Path(id): Path<String>,
    RawQuery(raw): RawQuery,
) -> ApiResult {
    api.authorize(&headers)?;
    let board = season_param(&api.seasons, &id)?;
    let pairs = query(raw.as_deref(), &["limit"])?;
    let limit = match find(&pairs, "limit") {
        None => DEFAULT_STANDINGS,
        Some(text) => number(text)
            .and_then(|n| usize::try_from(n).ok())
            .filter(|n| (1..=MAX_STANDINGS).contains(n))
            .ok_or(ApiError::bad("bad-limit", "limit must be 1..=10000"))?,
    };
    let snapshot = board.snapshot().ok_or(ApiError::new(
        StatusCode::SERVICE_UNAVAILABLE,
        "warming",
        "the season is still being read from the archive, retry",
    ))?;
    json(&snapshot.admin_json(limit, board.generation()))
}

// ---- revocation -----------------------------------------------------------------------

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RevokeBody {
    user: String,
    until_ms: u64,
}

#[derive(Serialize)]
struct RevokedJson {
    user: String,
    until_ms: u64,
    /// Live sockets of the user that were told to close (4403).
    closed: usize,
}

/// Longest an API ban change waits for its place in line and room in the driver's queue.
const BAN_QUEUE_WAIT: Duration = Duration::from_secs(2);
/// Longest an API ban change waits for its commit once queued.
const BAN_COMMIT_WAIT: Duration = Duration::from_secs(5);

fn not_stored() -> ApiError {
    ApiError::new(
        StatusCode::SERVICE_UNAVAILABLE,
        "not-stored",
        "the change is in force but not stored yet, so a restart before it is would undo it: send the same call again",
    )
}

/// Applies a deny-list change in memory (`apply`: in force at once, it returns what it did and
/// the matching store operation), queues it for the store and waits for the commit (D-63).
///
/// Runs as its own task, so a caller that goes away cannot leave the memory and the store apart
/// halfway, and the changes reach the store in the order they were applied (`ban_order` is
/// held until the change is queued). Bounded: no place in line within [`BAN_QUEUE_WAIT`] is
/// `503 busy` with nothing changed; no room in the queue by then, or no commit within
/// [`BAN_COMMIT_WAIT`], is `503 not-stored`, and the change still reaches the driver, which
/// keeps writing it until it lands.
async fn change_ban<T: Send + 'static>(
    api: &Arc<Api>,
    apply: impl FnOnce(&ConnCtx, u64) -> Result<(T, BanOp), ApiError> + Send + 'static,
) -> Result<T, ApiError> {
    let api = Arc::clone(api);
    let (reply, answer) = oneshot::channel();
    tokio::spawn(async move {
        let deadline = tokio::time::Instant::now() + BAN_QUEUE_WAIT;
        let Ok(order) = timeout_at(deadline, api.ban_order.lock()).await else {
            let _ = reply.send(Err(ApiError::new(
                StatusCode::SERVICE_UNAVAILABLE,
                "busy",
                "earlier deny-list changes are still waiting for the store; nothing changed, retry",
            )));
            return;
        };
        let (done, op) = match apply(&api.ctx, unix_ms()) {
            Ok(applied) => applied,
            Err(error) => {
                let _ = reply.send(Err(error));
                return;
            }
        };
        let (tx, committed) = oneshot::channel();
        let write = BanWrite { op, done: tx };
        match timeout_at(deadline, api.bans.reserve()).await {
            Ok(Ok(permit)) => permit.send(write),
            Ok(Err(_)) => {
                let _ = reply.send(Err(not_stored()));
                return;
            }
            Err(_) => {
                // The queue is full (the store is failing): answer now, but keep the place in
                // line until the change is queued, so it still lands, in order.
                let _ = reply.send(Err(not_stored()));
                if let Ok(permit) = api.bans.reserve().await {
                    permit.send(write);
                }
                return;
            }
        }
        drop(order);
        let stored = matches!(timeout(BAN_COMMIT_WAIT, committed).await, Ok(Ok(true)));
        let _ = reply.send(if stored { Ok(done) } else { Err(not_stored()) });
    });
    answer.await.unwrap_or_else(|_| {
        Err(ApiError::new(
            StatusCode::INTERNAL_SERVER_ERROR,
            "internal",
            "the change failed",
        ))
    })
}

/// `POST /api/v1/revoke {"user":"<id>","until_ms":<unix ms>}`: deny the user's tickets and
/// resume tokens until then and close their sockets with 4403. In force at once; stored before
/// the answer, so it survives a restart (D-63).
async fn revoke(State(api): State<Arc<Api>>, headers: HeaderMap, body: Bytes) -> ApiResult {
    api.authorize(&headers)?;
    let body: RevokeBody = serde_json::from_slice(&body).map_err(|_| {
        ApiError::bad(
            "bad-body",
            "expected {\"user\":\"<id>\",\"until_ms\":<unix ms>}",
        )
    })?;
    let user = user_id(&body.user)?;
    if body.until_ms <= unix_ms() {
        return Err(ApiError::bad(
            "bad-until",
            "until_ms must be in the future (DELETE /revoke/{user} lifts a ban)",
        ));
    }
    let until_ms = body.until_ms;
    let closed = change_ban(&api, move |ctx, now| {
        let closed = ctx.revoke_user(user, until_ms).map_err(|_| {
            ApiError::new(
                StatusCode::SERVICE_UNAVAILABLE,
                "full",
                "the deny list is full",
            )
        })?;
        let op = BanOp::Set {
            user,
            until_ms,
            created_ms: now,
        };
        Ok((closed, op))
    })
    .await?;
    tracing::warn!(
        user,
        until_ms = body.until_ms,
        closed,
        "user revoked through the API"
    );
    json(&RevokedJson {
        user: user.to_string(),
        until_ms: body.until_ms,
        closed,
    })
}

#[derive(Serialize)]
struct ClearedJson {
    user: String,
    cleared: bool,
}

/// `DELETE /api/v1/revoke/{user}`: lifts the ban, in memory and in the store; whether there was
/// one.
async fn unrevoke(
    State(api): State<Arc<Api>>,
    headers: HeaderMap,
    Path(user): Path<String>,
) -> ApiResult {
    api.authorize(&headers)?;
    let user = user_id(&user)?;
    let cleared = change_ban(&api, move |ctx, _| {
        Ok((ctx.clear_revocation(user), BanOp::Lift { user }))
    })
    .await?;
    tracing::warn!(user, cleared, "revocation lifted through the API");
    json(&ClearedJson {
        user: user.to_string(),
        cleared,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_key_comparison_accepts_only_the_exact_key() {
        let key = ApiKey::new("  0123456789abcdef0123456789abcdef\n").unwrap();
        assert!(key.matches("0123456789abcdef0123456789abcdef"));
        assert!(!key.matches("0123456789abcdef0123456789abcdeF"));
        assert!(!key.matches("0123456789abcdef0123456789abcdef "));
        assert!(!key.matches("0123456789abcdef0123456789abcde"));
        assert!(!key.matches(""));
        assert!(ApiKey::new("short").is_err());
        assert!(
            ApiKey::new("0123456789abcdef 0123456789abcdef").is_err(),
            "inner space"
        );
        assert_eq!(format!("{key:?}"), "ApiKey(***)");
    }

    fn row(id: u64) -> LiveRow {
        LiveRow {
            id,
            white: 1,
            black: 2,
            white_name: "1".into(),
            black_name: "2".into(),
            white_rating: 1500,
            black_rating: 1500,
            initial_cs: 18_000,
            increment_cs: 0,
            rated: false,
            ply: 0,
            last_move_unix_ms: 0,
        }
    }

    #[test]
    fn the_live_listing_pages_through_the_shards_in_id_order() {
        // 40 games spread over 5 shards (uneven), some shards empty.
        let mut by_shard: Vec<Vec<LiveRow>> = vec![Vec::new(); 7];
        for id in (1..=40).map(|n| n * 3) {
            by_shard[(id % 5) as usize].push(row(id));
        }
        let snapshots: Vec<Arc<[LiveRow]>> = by_shard.into_iter().map(Arc::from).collect();
        let ids = |rows: &[LiveRow]| rows.iter().map(|r| r.id).collect::<Vec<_>>();
        let everything = ids(&merge_live(&snapshots, None, 1_000));
        assert_eq!(everything, (1..=40).map(|n| n * 3).collect::<Vec<_>>());
        let mut seen = Vec::new();
        let mut after = None;
        loop {
            let page = merge_live(&snapshots, after, 7);
            seen.extend(ids(&page));
            if page.len() < 7 {
                break;
            }
            after = page.last().map(|r| r.id);
        }
        assert_eq!(seen, everything, "pages join without a gap or a repeat");
        assert!(merge_live(&snapshots, Some(120), 7).is_empty());
        assert_eq!(ids(&merge_live(&snapshots, Some(4), 2)), [6, 9]);
        assert!(merge_live(&[], None, 5).is_empty());
    }

    #[test]
    fn query_strings_are_validated_strictly() {
        let allowed = ["after", "limit"];
        assert_eq!(
            query(Some("limit=5&after=17.0000000a"), &allowed).unwrap(),
            vec![("limit", "5"), ("after", "17.0000000a")]
        );
        assert!(query(None, &allowed).unwrap().is_empty());
        for bad in [
            "limit",
            "limit=5&limit=6",
            "other=1",
            "limit=%35",
            "limit=1+2",
            "limit=a b",
            &format!("limit={}", "9".repeat(65)),
        ] {
            assert!(query(Some(bad), &allowed).is_err(), "{bad}");
        }
    }

    #[test]
    fn limits_cursors_and_ids_are_validated() {
        assert_eq!(limit(&[]).ok(), Some(DEFAULT_LIMIT));
        assert_eq!(limit(&[("limit", "200")]).ok(), Some(200));
        for bad in ["0", "201", "-1", "x", "99999999999999999999"] {
            assert!(limit(&[("limit", bad)]).is_err(), "{bad}");
        }
        let cursor = parse_cursor("1765000000000.0000000a").unwrap();
        assert_eq!(cursor.ended_ms, 1_765_000_000_000);
        assert_eq!(cursor_text(cursor), "1765000000000.0000000a");
        for bad in [
            "",
            "17",
            "17.",
            ".0000000a",
            "x.0000000a",
            "17.zzz",
            "17.0000000a.1",
        ] {
            assert!(parse_cursor(bad).is_err(), "{bad}");
        }
        assert!(
            user_id("0").is_err()
                && user_id("007").is_err()
                && user_id("9007199254740992").is_err()
        );
        assert_eq!(user_id("42").ok(), Some(42));
        assert!(
            game_id("0000000a").is_ok()
                && game_id("0000000").is_err()
                && game_id("0000000!").is_err()
        );
    }

    #[test]
    fn every_status_has_the_wire_name() {
        assert_eq!(status_name(Status::DrawAgreed), "draw");
        assert_eq!(status_name(Status::OutOfTime), "outoftime");
        assert_eq!(status_name(Status::NoStart), "noStart");
        assert_eq!(status_name(Status::Abandoned), "abandon");
        assert_eq!(result_token(Outcome::Draw), "1/2-1/2");
        assert_eq!(result_token(Outcome::None), "*");
    }
}
