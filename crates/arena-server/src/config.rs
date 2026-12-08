//! Process configuration: a TOML file plus environment overrides (`docs/ARCHITECTURE.md` §8).
//!
//! The file holds no secrets: certificate, private key and resume key are *paths*; the key
//! material is read from those files at start and on SIGHUP and is never part of [`Config`], so
//! `{config:?}` is safe to log. Every key can be overridden from the environment as
//! `ARENA__<SECTION>__<KEY>=<value>` (double underscores separate the path, case is ignored), for
//! example `ARENA__LIMITS__PER_USER_SOCKETS=3` or `ARENA__LISTEN__WS_ADDR=0.0.0.0:9443`. A value
//! is read as a TOML scalar (integer, boolean) and falls back to a plain string. Arrays of
//! tables (the keyring) come from the file only.

use std::collections::HashSet;
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::time::Duration;

use arena_core::season::{Control, SeasonRules, VoidWindow, parse_sessions};
use serde::Deserialize;
use thiserror::Error;

use crate::auth::MAX_USER_ID;
use crate::conn::MAX_SUBS;
use crate::lobby::{Perf, TimeControl};
use crate::season_task::{ConfiguredSeason, SEASON_READERS};
use crate::wire::MAX_OUTBOUND_BYTES;

/// Most `[[season]]` blocks.
pub const MAX_SEASONS: usize = 16;
/// Largest `pub.live_limit`.
pub const MAX_LIVE_LIMIT: usize = 500;
/// Largest `pub.game_cache`.
pub const MAX_GAME_CACHE: usize = 65_536;
/// Largest RD bound of a leaderboard or a season (display scale).
const MAX_RD: u16 = 500;
/// Longest activity window, in days.
const MAX_DAYS: u32 = 3_650;
/// Largest games bound of a leaderboard or a season.
const MAX_GAMES: u32 = 100_000;
/// Largest UTC ms a JSON client reads exactly (2^53 - 1).
const MAX_SAFE_MS: u64 = 9_007_199_254_740_991;
/// Largest local-day offset from UTC (UTC+14).
const MAX_DAY_OFFSET_MS: i64 = 14 * 3_600_000;
/// Most session windows of a season.
const MAX_SESSIONS: usize = 64;
/// Most disqualified users of a season.
const MAX_EXCLUDE: usize = 10_000;
/// Most void windows of a season.
const MAX_VOIDS: usize = 256;
/// Longest reason of a void window, in characters.
const MAX_VOID_REASON: usize = 200;

#[derive(Debug, Error)]
pub enum ConfigError {
    #[error("cannot read config file {path}: {source}")]
    Read {
        path: PathBuf,
        source: std::io::Error,
    },
    #[error("config file is not valid TOML: {0}")]
    Parse(String),
    #[error("environment override {0}: {1}")]
    Env(String, String),
    #[error("invalid configuration: {0}")]
    Invalid(String),
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct Config {
    pub listen: Listen,
    pub tls: Tls,
    pub auth: AuthConfig,
    pub limits: Limits,
    pub shards: Shards,
    pub store: StoreSection,
    pub journal: JournalSection,
    pub backup: BackupSection,
    pub lobby: LobbySection,
    pub archive_answer: ArchiveAnswerSection,
    pub api: ApiSection,
    pub spectate: SpectateSection,
    /// `[pub]`: the public read API (`pub` is a Rust keyword).
    #[serde(rename = "pub")]
    pub public: PubSection,
    /// `[[season]]`: the season ladders (D-56), at most [`MAX_SEASONS`].
    #[serde(rename = "season")]
    pub seasons: Vec<SeasonSection>,
    pub log: Log,
    pub dev: Dev,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct Listen {
    /// The public WebSocket listener (TLS in process).
    pub ws_addr: SocketAddr,
    /// Health (and, in a later slice, REST and metrics); plain HTTP, keep it on loopback.
    pub admin_addr: SocketAddr,
    /// `listen(2)` backlog of the WebSocket listener (the kernel caps it at `somaxconn`).
    pub backlog: u32,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct Tls {
    /// PEM certificate chain. Re-read on SIGHUP.
    pub cert_file: PathBuf,
    /// PEM private key (ECDSA P-256 recommended). Re-read on SIGHUP.
    pub key_file: PathBuf,
    /// Stateless TLS 1.3 session tickets (key rotated in memory, never persisted) so a
    /// reconnecting client skips the certificate signature. Not yet measured, see CAPACITY.md.
    pub session_tickets: bool,
}

/// One trusted portal key: tickets name it in their footer (`{"kid":"..."}`).
#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct KeyEntry {
    pub kid: String,
    /// Ed25519 public key, 64 hex characters (not secret).
    pub public_key: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct AuthConfig {
    /// Keyring. Rotation: add the new key, switch the portal to it, remove the old one after
    /// the longest ticket lifetime (60 s) plus the skew; SIGHUP applies it without a restart.
    pub keys: Vec<KeyEntry>,
    /// File with the resume-token HMAC key: at least 64 hex characters (32 bytes), for example
    /// `openssl rand -hex 32`. Re-read on SIGHUP.
    pub resume_key_file: PathBuf,
    /// Optional previous resume key, accepted for verification only: rotate by moving the
    /// current key here and putting a fresh one in `resume_key_file`, then SIGHUP.
    pub resume_key_previous_file: Option<PathBuf>,
    /// Tolerated clock difference between the portal and this server, in milliseconds.
    pub clock_skew_ms: u64,
    /// Most distinct ticket ids remembered for replay protection.
    pub replay_cap: usize,
    /// Lifetime of a resume token.
    pub resume_ttl_ms: u64,
    /// A chain of refreshed resume tokens ends this long after the original ticket login.
    pub resume_max_session_ms: u64,
    /// A connected socket gets a fresh resume token on a heartbeat after this age.
    pub resume_refresh_ms: u64,
    /// When non-empty, a WebSocket upgrade that carries an `Origin` header must match one of
    /// these exactly. Requests without `Origin` (bots, native apps) are not affected.
    pub allowed_origins: Vec<String>,
    /// Most users on the deny list at once (`Revocations`); entries past their time do not count.
    pub revocation_cap: usize,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct Limits {
    /// Cap on open TCP connections (handshaking and authenticated); further ones are dropped
    /// before TLS. The default is the first goal of D-20 (about 5,000 games, 10-12k sockets);
    /// set it from the measured capacity (docs/CAPACITY.md) once there is one. The process
    /// refuses to start when its file descriptor limit is below twice this plus a margin
    /// (`fdlimit`).
    pub max_sockets: usize,
    /// Authenticated sockets per user; the oldest is closed with 4409 beyond it.
    pub per_user_sockets: usize,
    /// Concurrent connections per client address (IPv6: per /64), sized for CGNAT.
    pub per_ip_sockets: usize,
    /// New connections per second per network (IPv4 /24, IPv6 /64) before TLS.
    pub new_conn_per_s: u32,
    /// Burst of that bucket.
    pub new_conn_burst: u32,
    /// TLS handshakes plus HTTP upgrades in flight at once.
    pub handshake_concurrency: usize,
    /// Handshakes in flight at once from one network (IPv4 /24, IPv6 /64): a slowloris from one
    /// network cannot take the whole `handshake_concurrency`.
    pub handshakes_per_net: usize,
    /// For this long after boot the per-network connection rate and burst are multiplied by
    /// `storm_multiplier`: after a restart every client reconnects at once (the drain spreads
    /// them over at most 15 s, a crash does not), often from shared addresses.
    pub storm_window_ms: u64,
    /// See `storm_window_ms`.
    pub storm_multiplier: u32,
    /// Budget for TLS handshake and HTTP upgrade together.
    pub handshake_timeout_ms: u64,
    /// The auth frame must arrive this long after the upgrade.
    pub first_frame_timeout_ms: u64,
    /// Heartbeat interval advertised to clients in `hello`.
    pub heartbeat_ms: u64,
    /// A socket silent for longer than this is closed (4408).
    pub idle_timeout_ms: u64,
    /// How often each registry shard looks for silent sockets.
    pub sweep_interval_ms: u64,
    /// A write that cannot finish in this time closes the socket.
    pub write_timeout_ms: u64,
    /// `max_write_buffer_size` of the WebSocket; at least `wire::MAX_OUTBOUND_BYTES`.
    pub write_buffer_cap: usize,
    /// Frames queued per socket before it is closed as a slow consumer.
    pub outbound_queue: usize,
    /// Bytes queued per socket before it is closed as a slow consumer (4408), alongside the
    /// frame count: 128 frames of a long game's `full` would be 11 MB. At least
    /// `wire::MAX_OUTBOUND_BYTES` so one `full` always fits.
    pub outbound_queue_bytes: usize,
    /// Per-socket token bucket: messages per second and burst.
    pub msg_per_s: u32,
    pub msg_burst: u32,
    /// Per-socket chat bucket (the chat handler of a later slice takes it from here).
    pub chat_per_s: u32,
    pub chat_burst: u32,
    /// Registry shards (power of two, rounded up).
    pub registry_shards: usize,
    /// `retry-after` seconds put into a 4503 close reason.
    pub retry_after_s: u32,
    /// Time clients get to disconnect after `reconnect` before the rest are closed (1012).
    pub shutdown_grace_ms: u64,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct Shards {
    /// Game shards `S`; a game lives in `shard_of(game_id, S)`.
    pub count: u32,
    /// Bounded input queue of each shard.
    pub queue: usize,
    /// Most live games per shard.
    pub max_games: usize,
    /// Most spectators per game.
    pub max_spectators: usize,
}

/// The SQLite store (`docs/ARCHITECTURE.md` §6). `path` is required unless the in-memory journal
/// is asked for.
#[derive(Debug, Clone, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct StoreSection {
    /// The database file. Its directory is created (0700) when missing; `<path>.lock`, `-wal` and
    /// `-shm` live beside it. The service user must be able to write the directory.
    pub path: PathBuf,
    /// Read pool size (recovery, backups, the lobby's rating reads, REST, the archive answer, the
    /// public API and the season folds). The archive answer takes `archive_answer.permits` of
    /// them, the public API `pub.read_concurrency` and the season folds
    /// `season_task::SEASON_READERS`; at least one more must stay for the rest (`validate`).
    pub readers: u32,
    /// Journal rotation period (D-17b).
    pub rotation_period_ms: u64,
    /// SQLite busy timeout of the writer; keep it below `journal.shed_games_age_ms`.
    pub writer_busy_timeout_ms: u64,
    /// Extra attempts of a batch after SQLITE_BUSY, inside the writer.
    pub busy_retries: u32,
    /// Sleep before busy retry n is this times n.
    pub busy_backoff_ms: u64,
    /// How often the WAL size is sampled.
    pub checkpoint_sample_ms: u64,
    /// PASSIVE checkpoint interval.
    pub checkpoint_passive_ms: u64,
    /// TRUNCATE instead of PASSIVE once the WAL is larger than this many MiB (D-19).
    pub checkpoint_truncate_above_mb: u64,
    /// Busy timeout of a TRUNCATE: the longest it can stall the writer (D-23).
    pub checkpoint_truncate_busy_ms: u64,
    /// Watchdog periods (each at least 10 s) in a row in which the checkpoint task failed and
    /// completed no PASSIVE or TRUNCATE before the process fails fast (systemd restarts it). A
    /// period in which nothing at all was counted fails at once: the task is gone.
    pub checkpoint_failed_periods: u32,
    /// Key of the game id permutation (`GameIdGen`). Any value; keep it for the life of the
    /// database so ids stay unpredictable in the same way. Changing it is safe (ids stay unique).
    pub game_id_key: u32,
}

/// The journal driver (`crate::driver`): batching, shedding, error policy.
#[derive(Debug, Clone, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct JournalSection {
    /// The writer takes every shard buffer at least this often.
    pub tick_ms: u64,
    /// `journal_age` above this sheds new games (seeks and challenges get `err busy`).
    pub shed_games_age_ms: u64,
    /// `journal_age` above this refuses new sockets of users without a live game (4503).
    pub shed_sockets_age_ms: u64,
    /// A store that fails continuously for this long makes `/readyz` 503 (games keep running).
    pub not_ready_after_ms: u64,
    /// Consecutive failed batches before the writer connection is rebuilt (`Writer::reopen`).
    pub reopen_after_failures: u32,
    /// First retry delay after a failed batch; doubles up to `backoff_cap_ms`.
    pub backoff_initial_ms: u64,
    pub backoff_cap_ms: u64,
    /// Longest the shutdown flush keeps trying to write the last batch.
    pub final_flush_timeout_ms: u64,
    /// A rotation pass spreads its snapshots over about this long (never more than a fraction of
    /// `store.rotation_period_ms`).
    pub rotation_spread_ms: u64,
    /// Pause between snapshot steps of a rotation pass.
    pub rotation_step_ms: u64,
    /// Most journal records one transaction writes. After an outage the buffers hold seconds of
    /// records; they are written in slices of this size so no transaction (and no writer stall)
    /// grows with the backlog.
    pub max_batch_records: usize,
    /// Rotation attempts (failed passes or failed store calls of the rotation itself) in a row
    /// after which new games are shed and an error is logged. Fewer failures only raise
    /// `arena_rotation_pending_seconds`.
    pub rotation_escalate_after: u32,
}

/// Periodic online backups into a directory on this box; copying them off the box is a cron
/// job of the owner (`docs/RUNBOOK.md`).
#[derive(Debug, Clone, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct BackupSection {
    /// Backup directory (created 0700). Unset: no backups.
    pub dir: Option<PathBuf>,
    /// Seconds between copies, at least [`MIN_BACKUP_INTERVAL_S`]: a copy reads the whole
    /// database.
    pub interval_s: u64,
    /// Newest backups kept.
    pub keep: u32,
    /// Free bytes that must remain on the backup directory's filesystem after a copy of twice
    /// the database (and WAL) size. Below that the copy is skipped and counted as failed, so a
    /// backup can never fill the disk the database lives on.
    pub min_free_bytes: u64,
}

/// Shortest `backup.interval_s`.
pub const MIN_BACKUP_INTERVAL_S: u64 = 300;

/// The lobby: quick pairing, seeks and friend challenges (`docs/ARCHITECTURE.md` §7).
#[derive(Debug, Clone, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct LobbySection {
    /// Requests the sockets may have queued for the lobby task; a full queue answers `err busy`.
    pub queue: usize,
    /// Pairing wave period.
    pub wave_ms: u64,
    /// A pool this large is paired at once instead of waiting for the next wave.
    pub wave_at: usize,
    /// A seek that found no partner leaves its pools after this long (`seek-end`).
    pub seek_ttl_ms: u64,
    /// Seeks one user may hold at once (one per pool).
    pub seeks_per_user: usize,
    /// Seeks of all users together.
    pub max_seeks: usize,
    /// Lifetime of a friend challenge (memory only: a restart forgets them).
    pub challenge_ttl_ms: u64,
    /// Open challenges one user may have.
    pub challenges_per_user: usize,
    /// Open challenges of all users together.
    pub max_challenges: usize,
    /// Seeks, challenges and accepts one user may send per minute.
    pub rate_per_min: u32,
    /// The longest the lobby waits for a rating row before it seeds from the ticket hint.
    pub rating_timeout_ms: u64,
    /// How long after a game's `End` is durable its two players may still offer a rematch.
    pub rematch_window_ms: u64,
    /// Lifetime of one rematch offer.
    pub rematch_ttl_ms: u64,
    /// Rematch slots of all users together.
    pub max_rematches: usize,
    /// Rated pools never pair two seeks from one address (the exact IPv4 address, the IPv6 /64 of
    /// the socket's peer, D-60). Casual pools always may; the device rule (`dh`) does not depend
    /// on this. Turn it off when many players share one address (a school or club behind one
    /// NAT, a load test). SIGHUP applies a change at the next pairing wave.
    pub same_network_rated: bool,
}

/// The answer to a `sub` for a game that is no longer in memory: its archived result
/// (`docs/ARCHITECTURE.md` §5, `docs/PROTOCOL.md` §3 `end` with `arch`).
#[derive(Debug, Clone, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct ArchiveAnswerSection {
    /// Lookups that may wait for the task; a full queue answers `err busy` with the game id.
    pub queue: usize,
    /// Reader connections the task uses at once, taken out of `store.readers`: the REST API's
    /// default `api.read_concurrency` is what remains (at least 1).
    pub permits: usize,
}

/// The authenticated REST API of the portal on the admin listener (`docs/PROTOCOL.md` §6).
#[derive(Debug, Clone, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct ApiSection {
    /// File with the bearer key (at least 32 characters, for example `openssl rand -hex 32`),
    /// read at start. Unset: no `/api/v1` routes are served.
    pub key_file: Option<PathBuf>,
    /// Reads running at once; 0 means `store.readers` minus `archive_answer.permits` (at least 1).
    pub read_concurrency: usize,
    /// Authenticated requests per second, and the burst.
    pub rate_per_s: u32,
    pub rate_burst: u32,
}

/// Guest watchers: sockets on `GET /watch` without a ticket (D-52). Their caps are their own,
/// on top of the listener's admission limits, and `validate` keeps them inside
/// `limits.max_sockets` next to the handshake budget, so guests never take the players' share.
#[derive(Debug, Clone, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct SpectateSection {
    /// Guest sockets at once (an estimate until measured on the VPS); 0 turns guests away.
    pub max_guest_sockets: usize,
    /// Guest sockets at once from one address (IPv6: one /64).
    pub guest_per_ip: usize,
    /// Games one guest socket may watch at once (at most `conn::MAX_SUBS`).
    pub guest_subs: usize,
    /// Guests per game, a seat count of its own next to `shards.max_spectators`.
    pub max_guests_per_game: usize,
    /// Per-guest-socket token bucket: messages per second and burst.
    pub guest_msg_per_s: u32,
    pub guest_msg_burst: u32,
    /// `frame-ancestors` of the viewer's CSP: who may embed the viewer in a frame.
    pub frame_ancestors: String,
}

/// The public read API `/pub/v1` on the TLS listener (D-54): unauthenticated, served from
/// memory snapshots and a bounded cache.
#[derive(Debug, Clone, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct PubSection {
    /// Serve `/pub/v1` and run the leaderboard refresh. The viewer and `/watch` do not depend
    /// on it; the season folds run whenever seasons are configured.
    pub enabled: bool,
    /// Requests per second per network (IPv4 /24, IPv6 /64), and the burst: beyond them 429.
    pub rate_per_s: u32,
    pub rate_burst: u32,
    /// Requests per second of everyone together: beyond it 503.
    pub global_rate_per_s: u32,
    /// Connections serving plain HTTP (the viewer and `/pub/v1`, not upgraded) at once: beyond
    /// it 503 and the connection closes. Inside `limits.max_sockets` next to the guests and the
    /// handshake budget, so browsers never take the players' sockets.
    pub max_http_conns: usize,
    /// Store reads at once of the public API (cache misses, the leaderboard refresh): a share of
    /// `store.readers`. The season folds have their own (`season_task::SEASON_READERS`).
    pub read_concurrency: usize,
    /// Most games in `/pub/v1/live`.
    pub live_limit: usize,
    /// Leaderboard filters: rated games played, highest RD, a rated game within this many days.
    pub lb_min_games: u32,
    pub lb_max_rd: u16,
    pub lb_active_days: u32,
    /// Seconds between two leaderboard refreshes (one query per perf).
    pub lb_refresh_s: u64,
    /// Archived games kept by `/pub/v1/games/{id}`.
    pub game_cache: usize,
}

/// One `[[season]]` (D-56, D-62). The rules are frozen once the season has started
/// (`docs/RUNBOOK.md`): changing them changes every standing retroactively. Only `exclude` and
/// `void` may change while running: SIGHUP applies them and the season is folded again
/// (`season_task::Seasons::reload`); a change of any other field is refused until a restart.
#[derive(Debug, Clone, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct SeasonSection {
    /// `[A-Za-z0-9_.-]{1,64}`, unique: the URL of the season.
    pub id: String,
    /// Display name, 1..=100 characters, no control characters.
    pub name: String,
    /// Perf name of the counted games (`bullet`, `blitz`, ...).
    pub perf: String,
    /// The window in UTC ms: a game counts if it started at or after `start_ms` and ended
    /// before `end_ms`.
    pub start_ms: u64,
    pub end_ms: u64,
    pub min_games: u32,
    pub min_opponents: u32,
    pub max_rd: u16,
    pub active_days: u32,
    pub pair_day_cap: u32,
    pub min_plies: u32,
    /// Offset of the local day from UTC (UTC+7 is 25200000).
    pub day_offset_ms: i64,
    /// Weekly windows of local time a counted game started in, `day HH:MM-HH:MM`
    /// (`"sat 20:00-22:30"`, `"sat 23:00-01:00"` runs into Sunday), never overlapping. Empty: any
    /// time.
    pub sessions: Vec<String>,
    /// The exact clock of counted games, `minutes+seconds` (`"5+3"`), of the season's perf.
    /// Absent: any clock of the perf.
    pub time_control: Option<String>,
    /// Disqualified user ids: no game involving them counts. Amendable (SIGHUP).
    pub exclude: Vec<u64>,
    /// Spans whose games never count (`[[season.void]]`). Amendable (SIGHUP).
    pub void: Vec<VoidSection>,
    /// Lets a SIGHUP amend `exclude` and `void` once the standings are final (default off: a
    /// final table changes only by a deliberate, announced correction). Read at every SIGHUP.
    pub amend_final: bool,
}

/// One `[[season.void]]`: games started at or after `from_ms` and before `to_ms` never count.
#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct VoidSection {
    pub from_ms: u64,
    pub to_ms: u64,
    /// Why (published with the standings): 1..=200 characters, no control characters.
    pub reason: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct Log {
    /// `error`, `warn`, `info`, `debug` or `trace`.
    pub level: String,
}

/// Switches that make the binary unsafe for production; each must be asked for.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct Dev {
    /// Run with the in-memory journal double instead of the store: nothing is persisted and a
    /// restart loses every game. Also `--dev-memory-journal`; without either the binary uses the
    /// store. Never set it in production.
    pub memory_journal: bool,
}

impl Default for Listen {
    fn default() -> Self {
        Self {
            ws_addr: SocketAddr::from(([0, 0, 0, 0], 8443)),
            admin_addr: SocketAddr::from(([127, 0, 0, 1], 9090)),
            backlog: 8192,
        }
    }
}

impl Default for Tls {
    fn default() -> Self {
        Self {
            cert_file: PathBuf::new(),
            key_file: PathBuf::new(),
            session_tickets: true,
        }
    }
}

impl Default for AuthConfig {
    fn default() -> Self {
        Self {
            keys: Vec::new(),
            resume_key_file: PathBuf::new(),
            resume_key_previous_file: None,
            clock_skew_ms: 5_000,
            replay_cap: 1_000_000,
            resume_ttl_ms: 15 * 60_000,
            resume_max_session_ms: 4 * 3_600_000,
            resume_refresh_ms: 10 * 60_000,
            allowed_origins: Vec::new(),
            revocation_cap: 10_000,
        }
    }
}

impl Default for Limits {
    fn default() -> Self {
        Self {
            max_sockets: 12_000,
            per_user_sockets: 4,
            per_ip_sockets: 200,
            new_conn_per_s: 20,
            new_conn_burst: 40,
            handshake_concurrency: 1024,
            handshakes_per_net: 64,
            storm_window_ms: 90_000,
            storm_multiplier: 5,
            handshake_timeout_ms: 5_000,
            first_frame_timeout_ms: 3_000,
            heartbeat_ms: 10_000,
            idle_timeout_ms: 30_000,
            sweep_interval_ms: 5_000,
            write_timeout_ms: 10_000,
            write_buffer_cap: MAX_OUTBOUND_BYTES,
            outbound_queue: 128,
            outbound_queue_bytes: 256 * 1024,
            msg_per_s: 20,
            msg_burst: 40,
            chat_per_s: 1,
            chat_burst: 3,
            registry_shards: 64,
            retry_after_s: 30,
            shutdown_grace_ms: 2_000,
        }
    }
}

impl Default for Shards {
    fn default() -> Self {
        Self {
            count: 32,
            queue: 8_192,
            max_games: 100_000,
            max_spectators: 200,
        }
    }
}

impl Default for StoreSection {
    fn default() -> Self {
        Self {
            path: PathBuf::new(),
            readers: 6,
            rotation_period_ms: 20_000,
            writer_busy_timeout_ms: 250,
            busy_retries: 5,
            busy_backoff_ms: 10,
            checkpoint_sample_ms: 100,
            checkpoint_passive_ms: 1_000,
            checkpoint_truncate_above_mb: 64,
            checkpoint_truncate_busy_ms: 20,
            checkpoint_failed_periods: 6,
            game_id_key: 0x5eed_1d17,
        }
    }
}

impl Default for JournalSection {
    fn default() -> Self {
        Self {
            tick_ms: 10,
            shed_games_age_ms: 250,
            shed_sockets_age_ms: 2_000,
            not_ready_after_ms: 30_000,
            reopen_after_failures: 5,
            backoff_initial_ms: 20,
            backoff_cap_ms: 1_000,
            final_flush_timeout_ms: 10_000,
            rotation_spread_ms: 5_000,
            rotation_step_ms: 100,
            max_batch_records: 50_000,
            rotation_escalate_after: 5,
        }
    }
}

impl Default for BackupSection {
    fn default() -> Self {
        Self {
            dir: None,
            interval_s: 3_600,
            keep: 24,
            min_free_bytes: 1 << 30,
        }
    }
}

impl Default for LobbySection {
    fn default() -> Self {
        Self {
            queue: 4_096,
            wave_ms: 2_000,
            wave_at: 20,
            seek_ttl_ms: 120_000,
            seeks_per_user: 4,
            max_seeks: 50_000,
            challenge_ttl_ms: 30 * 60_000,
            challenges_per_user: 3,
            max_challenges: 10_000,
            rate_per_min: 10,
            rating_timeout_ms: 250,
            rematch_window_ms: 120_000,
            rematch_ttl_ms: 60_000,
            max_rematches: 20_000,
            same_network_rated: true,
        }
    }
}

impl Default for ArchiveAnswerSection {
    fn default() -> Self {
        Self {
            queue: 4_096,
            permits: 2,
        }
    }
}

impl Default for ApiSection {
    fn default() -> Self {
        Self {
            key_file: None,
            read_concurrency: 0,
            rate_per_s: 50,
            rate_burst: 100,
        }
    }
}

impl Default for SpectateSection {
    fn default() -> Self {
        Self {
            max_guest_sockets: 3_000,
            guest_per_ip: 128,
            guest_subs: 4,
            max_guests_per_game: 2_000,
            guest_msg_per_s: 5,
            guest_msg_burst: 10,
            frame_ancestors: "'self'".to_owned(),
        }
    }
}

impl Default for PubSection {
    fn default() -> Self {
        Self {
            enabled: true,
            rate_per_s: 100,
            rate_burst: 300,
            global_rate_per_s: 1_000,
            max_http_conns: 2_000,
            read_concurrency: 1,
            live_limit: 100,
            lb_min_games: 20,
            lb_max_rd: 110,
            lb_active_days: 30,
            lb_refresh_s: 60,
            game_cache: 2_048,
        }
    }
}

impl Default for SeasonSection {
    fn default() -> Self {
        Self {
            id: String::new(),
            name: String::new(),
            perf: String::new(),
            start_ms: 0,
            end_ms: 0,
            min_games: 30,
            min_opponents: 10,
            max_rd: 110,
            active_days: 14,
            pair_day_cap: 2,
            min_plies: 10,
            day_offset_ms: 25_200_000,
            sessions: Vec::new(),
            time_control: None,
            exclude: Vec::new(),
            void: Vec::new(),
            amend_final: false,
        }
    }
}

impl Default for Log {
    fn default() -> Self {
        Self {
            level: "info".to_owned(),
        }
    }
}

impl Limits {
    pub fn handshake_timeout(&self) -> Duration {
        Duration::from_millis(self.handshake_timeout_ms)
    }
    pub fn first_frame_timeout(&self) -> Duration {
        Duration::from_millis(self.first_frame_timeout_ms)
    }
    pub fn write_timeout(&self) -> Duration {
        Duration::from_millis(self.write_timeout_ms)
    }
    pub fn sweep_interval(&self) -> Duration {
        Duration::from_millis(self.sweep_interval_ms)
    }
    pub fn shutdown_grace(&self) -> Duration {
        Duration::from_millis(self.shutdown_grace_ms)
    }
    /// The bucket a chat handler charges per chat message of one socket.
    pub fn chat_bucket(&self, now_ms: u64) -> crate::bucket::TokenBucket {
        crate::bucket::TokenBucket::new(self.chat_per_s, self.chat_burst, now_ms)
    }
}

impl Config {
    /// Reads `path` (when given), applies `ARENA__...` overrides from `env`, validates.
    pub fn load(
        path: Option<&Path>,
        env: impl IntoIterator<Item = (String, String)>,
    ) -> Result<Self, ConfigError> {
        let mut table = match path {
            Some(path) => {
                let text = std::fs::read_to_string(path).map_err(|source| ConfigError::Read {
                    path: path.to_owned(),
                    source,
                })?;
                text.parse::<toml::Table>()
                    .map_err(|e| ConfigError::Parse(e.to_string()))?
            }
            None => toml::Table::new(),
        };
        for (key, value) in env {
            if let Some(rest) = key.strip_prefix("ARENA__") {
                apply_override(&mut table, &key, rest, &value)?;
            }
        }
        let config: Config = table
            .try_into()
            .map_err(|e: toml::de::Error| ConfigError::Parse(e.to_string()))?;
        config.validate()?;
        Ok(config)
    }

    /// The `arena-store` configuration of `[store]`.
    pub fn store_config(&self) -> arena_store::StoreConfig {
        let s = &self.store;
        let mut cfg = arena_store::StoreConfig::new(s.path.clone());
        cfg.readers = s.readers;
        cfg.rotation_period = Duration::from_millis(s.rotation_period_ms);
        cfg.writer_busy_timeout = Duration::from_millis(s.writer_busy_timeout_ms);
        cfg.busy_retries = s.busy_retries;
        cfg.busy_backoff = Duration::from_millis(s.busy_backoff_ms);
        cfg.checkpoint = arena_store::CheckpointConfig {
            sample_every: Duration::from_millis(s.checkpoint_sample_ms),
            passive_every: Duration::from_millis(s.checkpoint_passive_ms),
            truncate_above_bytes: s.checkpoint_truncate_above_mb.saturating_mul(1 << 20),
            truncate_busy_timeout: Duration::from_millis(s.checkpoint_truncate_busy_ms),
        };
        cfg
    }

    /// `store.path` must be set when the store is used (everything but the in-memory journal).
    pub fn validate_store_path(&self) -> Result<(), ConfigError> {
        if self.store.path.as_os_str().is_empty() {
            return Err(ConfigError::Invalid(
                "store.path must be set (the database file)".to_owned(),
            ));
        }
        Ok(())
    }

    /// Use the in-memory journal double instead of the store? Only when asked for, by the
    /// command line (`cli_flag`) or `dev.memory_journal`.
    pub fn allows_memory_journal(&self, cli_flag: bool) -> bool {
        cli_flag || self.dev.memory_journal
    }

    /// Range checks that do not need the key and certificate files.
    pub fn validate(&self) -> Result<(), ConfigError> {
        let l = &self.limits;
        let a = &self.auth;
        let j = &self.journal;
        let s = &self.store;
        let lobby = &self.lobby;
        let api = &self.api;
        let archive = &self.archive_answer;
        let guests = &self.spectate;
        let public = &self.public;
        let checks: &[(bool, &str)] = &[
            (
                (1..=1024).contains(&self.shards.count),
                "shards.count must be 1..=1024",
            ),
            (self.shards.queue >= 64, "shards.queue must be at least 64"),
            (
                self.shards.max_games >= 1,
                "shards.max_games must be at least 1",
            ),
            (l.max_sockets >= 1, "limits.max_sockets must be at least 1"),
            (
                (1..=64).contains(&l.per_user_sockets),
                "limits.per_user_sockets must be 1..=64",
            ),
            (
                l.per_ip_sockets >= 1,
                "limits.per_ip_sockets must be at least 1",
            ),
            (
                l.new_conn_per_s >= 1 && l.new_conn_burst >= 1,
                "limits.new_conn_per_s and new_conn_burst must be at least 1",
            ),
            (
                l.handshake_concurrency >= 1 && l.handshakes_per_net >= 1,
                "limits.handshake_concurrency and handshakes_per_net must be at least 1",
            ),
            (
                l.storm_multiplier >= 1,
                "limits.storm_multiplier must be at least 1",
            ),
            (
                l.outbound_queue_bytes >= MAX_OUTBOUND_BYTES,
                "limits.outbound_queue_bytes must be at least 131072 (a full of the longest game)",
            ),
            (
                a.revocation_cap >= 1,
                "auth.revocation_cap must be at least 1",
            ),
            (
                l.handshake_timeout_ms >= 1
                    && l.first_frame_timeout_ms >= 1
                    && l.write_timeout_ms >= 1
                    && l.sweep_interval_ms >= 1,
                "limits timeouts and intervals must be at least 1 ms",
            ),
            (
                l.idle_timeout_ms > l.heartbeat_ms && l.heartbeat_ms >= 1,
                "limits.idle_timeout_ms must exceed limits.heartbeat_ms",
            ),
            (
                l.write_buffer_cap >= MAX_OUTBOUND_BYTES,
                "limits.write_buffer_cap must be at least 131072 (a full of the longest game)",
            ),
            (
                l.outbound_queue >= 2,
                "limits.outbound_queue must be at least 2",
            ),
            (
                l.msg_per_s >= 1 && l.msg_burst >= 1 && l.chat_per_s >= 1 && l.chat_burst >= 1,
                "limits message and chat buckets must be at least 1",
            ),
            (
                l.registry_shards >= 1,
                "limits.registry_shards must be at least 1",
            ),
            (
                (1..=65_535).contains(&self.listen.backlog),
                "listen.backlog must be 1..=65535",
            ),
            (
                a.clock_skew_ms <= 30_000,
                "auth.clock_skew_ms must be at most 30000",
            ),
            (a.replay_cap >= 1, "auth.replay_cap must be at least 1"),
            (
                a.resume_ttl_ms >= 1_000 && a.resume_ttl_ms <= a.resume_max_session_ms,
                "auth.resume_ttl_ms must be 1 s or more and at most auth.resume_max_session_ms",
            ),
            (
                a.resume_refresh_ms >= 1 && a.resume_refresh_ms < a.resume_ttl_ms,
                "auth.resume_refresh_ms must be below auth.resume_ttl_ms",
            ),
            (
                a.allowed_origins.iter().all(|o| !o.is_empty()),
                "auth.allowed_origins must not contain empty strings",
            ),
            (
                (1..=64).contains(&s.readers),
                "store.readers must be 1..=64",
            ),
            (
                s.rotation_period_ms >= 1_000,
                "store.rotation_period_ms must be at least 1000",
            ),
            (
                s.checkpoint_sample_ms >= 1
                    && s.checkpoint_passive_ms >= s.checkpoint_sample_ms
                    && s.checkpoint_truncate_busy_ms >= 1
                    && s.checkpoint_truncate_above_mb >= 1
                    && s.checkpoint_failed_periods >= 1,
                "store checkpoint intervals and limits must be at least 1, and checkpoint_passive_ms at least checkpoint_sample_ms",
            ),
            (
                j.tick_ms >= 1 && j.tick_ms <= 1_000,
                "journal.tick_ms must be 1..=1000",
            ),
            (
                j.shed_games_age_ms >= 1 && j.shed_sockets_age_ms > j.shed_games_age_ms,
                "journal.shed_sockets_age_ms must exceed journal.shed_games_age_ms, which must be at least 1",
            ),
            (
                j.backoff_initial_ms >= 1 && j.backoff_cap_ms >= j.backoff_initial_ms,
                "journal.backoff_cap_ms must be at least journal.backoff_initial_ms, which must be at least 1",
            ),
            (
                j.reopen_after_failures >= 1
                    && j.not_ready_after_ms >= 1
                    && j.final_flush_timeout_ms >= 1
                    && j.rotation_escalate_after >= 1
                    && j.max_batch_records >= 1,
                "journal.reopen_after_failures, not_ready_after_ms, final_flush_timeout_ms, rotation_escalate_after and max_batch_records must be at least 1",
            ),
            (
                j.rotation_spread_ms >= 1
                    && j.rotation_step_ms >= 1
                    && j.rotation_spread_ms <= s.rotation_period_ms / 2,
                "journal.rotation_spread_ms must be 1..=half of store.rotation_period_ms, and rotation_step_ms at least 1",
            ),
            (
                self.backup.interval_s >= MIN_BACKUP_INTERVAL_S && self.backup.keep >= 1,
                "backup.interval_s must be at least 300 and backup.keep at least 1",
            ),
            (
                lobby.queue >= 1
                    && lobby.wave_ms >= 1
                    && lobby.wave_at >= 2
                    && lobby.seek_ttl_ms >= 1_000
                    && lobby.challenge_ttl_ms >= 1_000
                    && lobby.rating_timeout_ms >= 1,
                "lobby.queue, wave_ms, rating_timeout_ms must be at least 1, wave_at at least 2, and the seek and challenge lifetimes at least 1000 ms",
            ),
            (
                (1..=64).contains(&lobby.seeks_per_user)
                    && lobby.max_seeks >= lobby.seeks_per_user
                    && (1..=64).contains(&lobby.challenges_per_user)
                    && lobby.max_challenges >= lobby.challenges_per_user
                    && lobby.rate_per_min >= 1,
                "lobby.seeks_per_user and challenges_per_user must be 1..=64, the totals at least those, and rate_per_min at least 1",
            ),
            (
                lobby.rematch_ttl_ms >= 1_000
                    && lobby.rematch_window_ms >= lobby.rematch_ttl_ms
                    && lobby.max_rematches >= 1,
                "lobby.rematch_ttl_ms must be at least 1000, rematch_window_ms at least rematch_ttl_ms, and max_rematches at least 1",
            ),
            (
                archive.queue >= 1 && (1..=s.readers as usize).contains(&archive.permits),
                "archive_answer.queue must be at least 1 and archive_answer.permits 1..=store.readers",
            ),
            (
                (1..=64).contains(&public.read_concurrency)
                    && archive
                        .permits
                        .saturating_add(public.read_concurrency)
                        .saturating_add(SEASON_READERS)
                        < s.readers as usize,
                "pub.read_concurrency must be 1..=64, and archive_answer.permits plus pub.read_concurrency plus the season folds' reader (1) below store.readers: the lobby, REST and backups need a reader connection of their own",
            ),
            (
                guests
                    .max_guest_sockets
                    .saturating_add(public.max_http_conns)
                    .saturating_add(l.handshake_concurrency)
                    <= l.max_sockets,
                "spectate.max_guest_sockets plus pub.max_http_conns plus limits.handshake_concurrency must not exceed limits.max_sockets: guests and browsers must leave the players their sockets",
            ),
            (
                guests.guest_per_ip >= 1
                    && (1..=MAX_SUBS).contains(&guests.guest_subs)
                    && guests.max_guests_per_game >= 1
                    && guests.guest_msg_per_s >= 1
                    && guests.guest_msg_burst >= 1,
                "spectate.guest_per_ip, max_guests_per_game, guest_msg_per_s and guest_msg_burst must be at least 1, and guest_subs 1..=16",
            ),
            (
                crate::viewer::content_security_policy(&guests.frame_ancestors).is_ok(),
                "spectate.frame_ancestors must be non-empty printable ASCII without ';' or ','",
            ),
            (
                public.rate_per_s >= 1 && public.rate_burst >= 1 && public.global_rate_per_s >= 1,
                "pub.rate_per_s, rate_burst and global_rate_per_s must be at least 1",
            ),
            (
                (1..=MAX_LIVE_LIMIT).contains(&public.live_limit)
                    && (1..=MAX_GAME_CACHE).contains(&public.game_cache),
                "pub.live_limit must be 1..=500 and pub.game_cache 1..=65536",
            ),
            (
                (1..=MAX_RD).contains(&public.lb_max_rd)
                    && (1..=MAX_DAYS).contains(&public.lb_active_days)
                    && (1..=3_600).contains(&public.lb_refresh_s)
                    && public.lb_min_games <= MAX_GAMES,
                "pub.lb_max_rd must be 1..=500, lb_active_days 1..=3650, lb_refresh_s 1..=3600 and lb_min_games at most 100000",
            ),
            (
                api.rate_per_s >= 1 && api.rate_burst >= 1 && api.read_concurrency <= 1_024,
                "api.rate_per_s and api.rate_burst must be at least 1 and api.read_concurrency at most 1024",
            ),
            (
                matches!(
                    self.log.level.as_str(),
                    "error" | "warn" | "info" | "debug" | "trace"
                ),
                "log.level must be error, warn, info, debug or trace",
            ),
        ];
        if let Some((_, why)) = checks.iter().find(|(ok, _)| !ok) {
            return Err(ConfigError::Invalid((*why).to_owned()));
        }
        self.validate_seasons()
    }

    /// Every `[[season]]`: a unique id of the URL alphabet, a name, a known perf, a window and
    /// rules inside sane bounds.
    fn validate_seasons(&self) -> Result<(), ConfigError> {
        if self.seasons.len() > MAX_SEASONS {
            return Err(ConfigError::Invalid(format!(
                "at most {MAX_SEASONS} [[season]] blocks"
            )));
        }
        for (index, season) in self.seasons.iter().enumerate() {
            let bad =
                |why: &str| ConfigError::Invalid(format!("[[season]] number {}: {why}", index + 1));
            if !is_season_id(&season.id) {
                return Err(bad("id must be 1..=64 of A-Z a-z 0-9 _ . -"));
            }
            if self.seasons[..index].iter().any(|s| s.id == season.id) {
                return Err(bad("id is used by an earlier season"));
            }
            let name_chars = season.name.chars().count();
            if !(1..=100).contains(&name_chars) || season.name.chars().any(char::is_control) {
                return Err(bad(
                    "name must be 1..=100 characters without control characters",
                ));
            }
            if Perf::from_name(&season.perf).is_none() {
                return Err(bad(
                    "perf must be ultrabullet, bullet, blitz, rapid or classical",
                ));
            }
            if season.start_ms >= season.end_ms || season.end_ms > MAX_SAFE_MS {
                return Err(bad(
                    "start_ms must be below end_ms, and end_ms at most 9007199254740991",
                ));
            }
            let rules_ok = (1..=MAX_GAMES).contains(&season.min_games)
                && (1..=1_000).contains(&season.min_opponents)
                && (1..=MAX_RD).contains(&season.max_rd)
                && (1..=MAX_DAYS).contains(&season.active_days)
                && (1..=1_000).contains(&season.pair_day_cap)
                && season.min_plies <= 1_000
                && season.day_offset_ms.abs() <= MAX_DAY_OFFSET_MS;
            if !rules_ok {
                return Err(bad(
                    "min_games must be 1..=100000, min_opponents 1..=1000, max_rd 1..=500, active_days 1..=3650, pair_day_cap 1..=1000, min_plies at most 1000 and day_offset_ms within 14 hours",
                ));
            }
            season.validate_contest().map_err(|why| bad(&why))?;
        }
        Ok(())
    }

    /// What SIGHUP hands to `Seasons::reload`: every season's rules and `amend_final`.
    pub fn season_reload(&self) -> Vec<ConfiguredSeason> {
        self.seasons
            .iter()
            .filter_map(|s| {
                Some(ConfiguredSeason {
                    rules: s.rules()?,
                    amend_final: s.amend_final,
                })
            })
            .collect()
    }

    /// The rules of every configured season, in file order (all valid after [`Config::load`]).
    pub fn season_rules(&self) -> Vec<SeasonRules> {
        self.seasons
            .iter()
            .filter_map(SeasonSection::rules)
            .collect()
    }
}

impl SeasonSection {
    /// The contest rules (D-62): sessions, time control, exclusions and void windows.
    fn validate_contest(&self) -> Result<(), String> {
        if self.sessions.len() > MAX_SESSIONS {
            return Err(format!("at most {MAX_SESSIONS} sessions"));
        }
        parse_sessions(&self.sessions).map_err(|e| e.to_string())?;
        if let Some(text) = &self.time_control {
            let control = Control::parse(text).map_err(|e| e.to_string())?;
            let of_perf = TimeControl::new(control.minutes * 60, control.increment_s)
                .is_some_and(|tc| Perf::from_name(&self.perf) == Some(tc.perf()));
            if !of_perf {
                return Err(format!(
                    "time_control `{text}` must be a lobby clock (15 s..=3 h, increment at most 180 s) of the season's perf {}",
                    self.perf
                ));
            }
        }
        if self.exclude.len() > MAX_EXCLUDE {
            return Err(format!("at most {MAX_EXCLUDE} excluded users"));
        }
        let mut seen = HashSet::with_capacity(self.exclude.len());
        for user in &self.exclude {
            if !(1..=MAX_USER_ID).contains(user) || !seen.insert(*user) {
                return Err(format!(
                    "exclude: {user} must be a user id in 1..=9007199254740991, listed once"
                ));
            }
        }
        if self.void.len() > MAX_VOIDS {
            return Err(format!("at most {MAX_VOIDS} void windows"));
        }
        for v in &self.void {
            let reason_chars = v.reason.chars().count();
            if v.from_ms >= v.to_ms
                || v.to_ms > MAX_SAFE_MS
                || !(1..=MAX_VOID_REASON).contains(&reason_chars)
                || v.reason.chars().any(char::is_control)
            {
                return Err(format!(
                    "void window {}..{}: from_ms must be below to_ms (at most 9007199254740991) and the reason 1..={MAX_VOID_REASON} characters without control characters",
                    v.from_ms, v.to_ms
                ));
            }
        }
        Ok(())
    }

    /// The fold's rules; `None` for a section `validate` refuses.
    pub fn rules(&self) -> Option<SeasonRules> {
        Some(SeasonRules {
            id: self.id.clone(),
            name: self.name.clone(),
            perf: Perf::from_name(&self.perf)?.code(),
            start_ms: self.start_ms,
            end_ms: self.end_ms,
            min_games: self.min_games,
            min_opponents: self.min_opponents,
            max_rd: self.max_rd,
            active_days: self.active_days,
            pair_day_cap: self.pair_day_cap,
            min_plies: self.min_plies,
            day_offset_ms: self.day_offset_ms,
            sessions: parse_sessions(&self.sessions).ok()?,
            time_control: match &self.time_control {
                Some(text) => Some(Control::parse(text).ok()?),
                None => None,
            },
            exclude: self.exclude.iter().copied().collect(),
            void: self
                .void
                .iter()
                .map(|v| VoidWindow {
                    from_ms: v.from_ms,
                    to_ms: v.to_ms,
                    reason: v.reason.clone(),
                })
                .collect(),
        })
    }
}

/// A season id: 1..=64 of `A-Z a-z 0-9 _ . -`, so it can stand in a URL path as it is.
pub fn is_season_id(text: &str) -> bool {
    (1..=64).contains(&text.len())
        && text
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b'-'))
}

/// Sets `table[a][b]... = value` for the path `A__B__...`.
fn apply_override(
    table: &mut toml::Table,
    key: &str,
    path: &str,
    value: &str,
) -> Result<(), ConfigError> {
    let bad = |why: &str| ConfigError::Env(key.to_owned(), why.to_owned());
    let segments: Vec<String> = path.split("__").map(str::to_ascii_lowercase).collect();
    let Some((leaf, parents)) = segments.split_last() else {
        return Err(bad("empty path"));
    };
    if leaf.is_empty() || parents.iter().any(String::is_empty) {
        return Err(bad("empty path segment"));
    }
    let mut cursor = table;
    for segment in parents {
        let next = cursor
            .entry(segment.clone())
            .or_insert_with(|| toml::Value::Table(toml::Table::new()));
        cursor = next
            .as_table_mut()
            .ok_or_else(|| bad("a parent of this key is not a table"))?;
    }
    cursor.insert(leaf.clone(), scalar(value));
    Ok(())
}

/// A TOML integer or boolean when the text is one, a string otherwise.
fn scalar(text: &str) -> toml::Value {
    match text {
        "true" => toml::Value::Boolean(true),
        "false" => toml::Value::Boolean(false),
        _ => text.parse::<i64>().map_or_else(
            |_| toml::Value::String(text.to_owned()),
            toml::Value::Integer,
        ),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn env(pairs: &[(&str, &str)]) -> Vec<(String, String)> {
        pairs
            .iter()
            .map(|(k, v)| ((*k).to_owned(), (*v).to_owned()))
            .collect()
    }

    #[test]
    fn defaults_are_valid_and_match_the_architecture() {
        let c = Config::load(None, []).unwrap();
        assert_eq!(c.shards.count, 32);
        assert_eq!(c.limits.per_user_sockets, 4);
        assert_eq!(c.limits.per_ip_sockets, 200);
        assert_eq!(c.limits.new_conn_per_s, 20);
        assert_eq!(c.limits.handshake_concurrency, 1024);
        assert_eq!(c.limits.handshake_timeout_ms, 5_000);
        assert_eq!(c.limits.first_frame_timeout_ms, 3_000);
        assert_eq!(c.limits.heartbeat_ms, 10_000);
        assert_eq!(c.limits.idle_timeout_ms, 30_000);
        assert_eq!(c.limits.sweep_interval_ms, 5_000);
        assert_eq!(c.limits.msg_per_s, 20);
        assert_eq!(c.limits.msg_burst, 40);
        assert_eq!((c.limits.chat_per_s, c.limits.chat_burst), (1, 3));
        assert_eq!(c.limits.outbound_queue, 128);
        assert_eq!(c.limits.outbound_queue_bytes, 256 * 1024);
        assert!(c.limits.write_buffer_cap >= 128 * 1024);
        assert_eq!(c.limits.max_sockets, 12_000, "D-20: the first goal");
        assert_eq!(c.limits.handshakes_per_net, 64);
        assert_eq!(
            (c.limits.storm_window_ms, c.limits.storm_multiplier),
            (90_000, 5)
        );
        assert!(!c.dev.memory_journal);
        assert_eq!(c.auth.replay_cap, 1_000_000);
        assert_eq!(c.auth.resume_ttl_ms, 900_000);
        let mut chat = c.limits.chat_bucket(0);
        assert!(chat.allow(0) && chat.allow(0) && chat.allow(0) && !chat.allow(0));
    }

    #[test]
    fn file_and_environment_overrides_merge() {
        let dir = std::env::temp_dir().join(format!("arena-cfg-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("arena.toml");
        std::fs::write(
            &file,
            r#"
            [listen]
            ws_addr = "127.0.0.1:9443"
            [limits]
            per_user_sockets = 2
            [[auth.keys]]
            kid = "k1"
            public_key = "00"
            "#,
        )
        .unwrap();
        let c = Config::load(
            Some(&file),
            env(&[
                ("ARENA__LIMITS__PER_USER_SOCKETS", "3"),
                ("ARENA__LIMITS__MAX_SOCKETS", "500"),
                ("ARENA__LIMITS__HANDSHAKE_CONCURRENCY", "100"),
                ("ARENA__SPECTATE__MAX_GUEST_SOCKETS", "300"),
                ("ARENA__PUB__MAX_HTTP_CONNS", "100"),
                ("ARENA__TLS__SESSION_TICKETS", "false"),
                ("ARENA__TLS__CERT_FILE", "/etc/arena/cert.pem"),
                ("ARENA_CONFIG", "ignored"),
                ("PATH", "ignored"),
            ]),
        )
        .unwrap();
        assert_eq!(c.listen.ws_addr.port(), 9443);
        assert_eq!(c.limits.per_user_sockets, 3, "env beats the file");
        assert_eq!(c.limits.max_sockets, 500);
        assert!(!c.tls.session_tickets);
        assert_eq!(c.tls.cert_file, Path::new("/etc/arena/cert.pem"));
        assert_eq!(c.auth.keys.len(), 1);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn invalid_values_are_refused() {
        let cases = [
            ("ARENA__SHARDS__COUNT", "0"),
            ("ARENA__LIMITS__PER_USER_SOCKETS", "0"),
            ("ARENA__LIMITS__WRITE_BUFFER_CAP", "65536"),
            ("ARENA__LIMITS__IDLE_TIMEOUT_MS", "5000"),
            ("ARENA__LIMITS__OUTBOUND_QUEUE", "1"),
            ("ARENA__LIMITS__OUTBOUND_QUEUE_BYTES", "1000"),
            ("ARENA__LIMITS__HANDSHAKES_PER_NET", "0"),
            ("ARENA__LIMITS__STORM_MULTIPLIER", "0"),
            ("ARENA__AUTH__REVOCATION_CAP", "0"),
            ("ARENA__AUTH__CLOCK_SKEW_MS", "60000"),
            ("ARENA__LOG__LEVEL", "chatty"),
            ("ARENA__BACKUP__INTERVAL_S", "299"),
            ("ARENA__JOURNAL__MAX_BATCH_RECORDS", "0"),
            ("ARENA__JOURNAL__ROTATION_ESCALATE_AFTER", "0"),
            ("ARENA__STORE__CHECKPOINT_FAILED_PERIODS", "0"),
        ];
        for (key, value) in cases {
            let err = Config::load(None, env(&[(key, value)])).unwrap_err();
            assert!(
                matches!(err, ConfigError::Invalid(_)),
                "{key}={value}: {err}"
            );
        }
    }

    #[test]
    fn the_memory_journal_must_be_asked_for() {
        let c = Config::load(None, []).unwrap();
        assert!(!c.allows_memory_journal(false));
        assert!(c.allows_memory_journal(true), "the command-line flag");
        let c = Config::load(None, env(&[("ARENA__DEV__MEMORY_JOURNAL", "true")])).unwrap();
        assert!(c.allows_memory_journal(false), "the config key");
    }

    #[test]
    fn unknown_keys_and_bad_types_are_errors() {
        assert!(matches!(
            Config::load(None, env(&[("ARENA__LIMITS__NOPE", "1")])),
            Err(ConfigError::Parse(_))
        ));
        assert!(matches!(
            Config::load(None, env(&[("ARENA__LISTEN__WS_ADDR", "not an address")])),
            Err(ConfigError::Parse(_))
        ));
        assert!(matches!(
            Config::load(None, env(&[("ARENA__LIMITS__", "1")])),
            Err(ConfigError::Env(..))
        ));
        let scalar_parent = env(&[
            ("ARENA__SHARDS__COUNT", "4"),
            ("ARENA__SHARDS__COUNT__X", "1"),
        ]);
        assert!(matches!(
            Config::load(None, scalar_parent),
            Err(ConfigError::Env(..))
        ));
    }

    #[test]
    fn the_example_config_of_the_deploy_directory_is_valid() {
        let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../deploy/arena.toml");
        let c = Config::load(Some(&path), []).unwrap();
        assert_eq!(c.store.path, Path::new("/var/lib/arena/arena.db"));
        assert_eq!(c.listen.ws_addr.port(), 443);
        assert!(c.validate_store_path().is_ok());
        assert_eq!(c.backup.keep, 24);
    }

    #[test]
    fn store_and_journal_defaults_match_the_architecture() {
        let c = Config::load(None, []).unwrap();
        assert_eq!(c.store.rotation_period_ms, 20_000, "D-17b");
        assert_eq!(c.store.checkpoint_truncate_above_mb, 64, "D-19");
        assert_eq!(c.store.checkpoint_truncate_busy_ms, 20, "D-23");
        assert_eq!((c.journal.tick_ms, c.journal.shed_games_age_ms), (10, 250));
        assert_eq!(c.journal.shed_sockets_age_ms, 2_000);
        assert_eq!(c.journal.not_ready_after_ms, 30_000);
        assert_eq!(c.journal.reopen_after_failures, 5);
        assert_eq!(c.journal.max_batch_records, 50_000);
        assert_eq!(c.journal.rotation_escalate_after, 5);
        assert_eq!(c.store.checkpoint_failed_periods, 6);
        assert_eq!(
            (c.backup.interval_s, c.backup.min_free_bytes),
            (3_600, 1 << 30)
        );
        assert!(c.validate_store_path().is_err(), "the path has no default");
        let sc = c.store_config();
        assert_eq!(sc.rotation_period.as_secs(), 20);
        assert_eq!(sc.checkpoint.truncate_above_bytes, 64 << 20);
        assert!(c.backup.dir.is_none());
    }

    #[test]
    fn lobby_and_api_defaults_match_the_protocol_and_bad_values_are_refused() {
        let c = Config::load(None, []).unwrap();
        let l = &c.lobby;
        assert_eq!((l.wave_ms, l.wave_at, l.rate_per_min), (2_000, 20, 10));
        assert_eq!((l.seek_ttl_ms, l.challenge_ttl_ms), (120_000, 1_800_000));
        assert_eq!(
            (l.rematch_window_ms, l.rematch_ttl_ms, l.max_rematches),
            (120_000, 60_000, 20_000)
        );
        assert!(
            l.same_network_rated,
            "rated pools refuse same-network pairs"
        );
        assert_eq!(
            (c.archive_answer.queue, c.archive_answer.permits),
            (4_096, 2)
        );
        assert!(c.api.key_file.is_none(), "no REST API without a key");
        for (key, value) in [
            ("ARENA__LOBBY__WAVE_AT", "1"),
            ("ARENA__LOBBY__RATE_PER_MIN", "0"),
            ("ARENA__LOBBY__SEEKS_PER_USER", "0"),
            ("ARENA__LOBBY__MAX_SEEKS", "1"),
            ("ARENA__LOBBY__SEEK_TTL_MS", "10"),
            ("ARENA__LOBBY__QUEUE", "0"),
            ("ARENA__LOBBY__REMATCH_TTL_MS", "10"),
            ("ARENA__LOBBY__REMATCH_WINDOW_MS", "1000"),
            ("ARENA__LOBBY__MAX_REMATCHES", "0"),
            ("ARENA__ARCHIVE_ANSWER__QUEUE", "0"),
            ("ARENA__ARCHIVE_ANSWER__PERMITS", "0"),
            ("ARENA__ARCHIVE_ANSWER__PERMITS", "5"),
            ("ARENA__API__RATE_PER_S", "0"),
            ("ARENA__API__READ_CONCURRENCY", "5000"),
        ] {
            let err = Config::load(None, env(&[(key, value)])).unwrap_err();
            assert!(
                matches!(err, ConfigError::Invalid(_)),
                "{key}={value}: {err}"
            );
        }
    }

    #[test]
    fn the_archive_answer_and_the_public_api_leave_a_reader_connection_to_the_rest() {
        let c = Config::load(None, []).unwrap();
        assert_eq!(
            (
                c.store.readers,
                c.archive_answer.permits,
                c.public.read_concurrency,
                SEASON_READERS
            ),
            (6, 2, 1, 1),
            "D-54: one reader for the public API, one for the season folds, two left for the lobby, REST and backups"
        );
        let all = [
            ("ARENA__STORE__READERS", "6"),
            ("ARENA__ARCHIVE_ANSWER__PERMITS", "4"),
        ];
        let err = Config::load(None, env(&all)).unwrap_err();
        let ConfigError::Invalid(message) = err else {
            panic!("expected Invalid");
        };
        assert!(message.contains("archive_answer.permits") && message.contains("store.readers"));
        let fewer = [all[0], ("ARENA__ARCHIVE_ANSWER__PERMITS", "3")];
        assert!(Config::load(None, env(&fewer)).is_ok());
        let wider = [all[0], all[1], ("ARENA__PUB__READ_CONCURRENCY", "0")];
        assert!(Config::load(None, env(&wider)).is_err(), "at least one");
        assert!(
            Config::load(None, env(&[("ARENA__STORE__READERS", "4")])).is_err(),
            "2 + 1 + 1 leave nothing for the rest"
        );
    }

    #[test]
    fn spectate_and_pub_defaults_match_the_decisions_and_bad_values_are_refused() {
        let c = Config::load(None, []).unwrap();
        let g = &c.spectate;
        assert_eq!(
            (
                g.max_guest_sockets,
                g.guest_per_ip,
                g.guest_subs,
                g.max_guests_per_game
            ),
            (3_000, 128, 4, 2_000),
            "D-52; an address may be a NAT of a whole audience"
        );
        assert_eq!((g.guest_msg_per_s, g.guest_msg_burst), (5, 10));
        assert_eq!(g.frame_ancestors, "'self'");
        let p = &c.public;
        assert!(p.enabled);
        assert_eq!(
            (
                p.rate_per_s,
                p.rate_burst,
                p.global_rate_per_s,
                p.max_http_conns
            ),
            (100, 300, 1_000, 2_000),
            "D-54; a network may be a NAT of a whole audience"
        );
        assert_eq!(
            (p.live_limit, p.game_cache, p.lb_refresh_s),
            (100, 2_048, 60)
        );
        assert_eq!(
            (p.lb_min_games, p.lb_max_rd, p.lb_active_days),
            (20, 110, 30)
        );
        assert!(c.seasons.is_empty());
        for (key, value) in [
            ("ARENA__SPECTATE__GUEST_PER_IP", "0"),
            ("ARENA__SPECTATE__GUEST_SUBS", "0"),
            ("ARENA__SPECTATE__GUEST_SUBS", "17"),
            ("ARENA__SPECTATE__MAX_GUESTS_PER_GAME", "0"),
            ("ARENA__SPECTATE__GUEST_MSG_PER_S", "0"),
            ("ARENA__SPECTATE__FRAME_ANCESTORS", "'self'; script-src *"),
            ("ARENA__SPECTATE__FRAME_ANCESTORS", ""),
            ("ARENA__PUB__RATE_PER_S", "0"),
            ("ARENA__PUB__GLOBAL_RATE_PER_S", "0"),
            ("ARENA__PUB__LIVE_LIMIT", "0"),
            ("ARENA__PUB__LIVE_LIMIT", "501"),
            ("ARENA__PUB__GAME_CACHE", "0"),
            ("ARENA__PUB__LB_REFRESH_S", "0"),
            ("ARENA__PUB__LB_ACTIVE_DAYS", "0"),
            ("ARENA__PUB__LB_MAX_RD", "0"),
        ] {
            let err = Config::load(None, env(&[(key, value)])).unwrap_err();
            assert!(
                matches!(err, ConfigError::Invalid(_)),
                "{key}={value}: {err}"
            );
        }
        assert!(
            Config::load(None, env(&[("ARENA__SPECTATE__MAX_GUEST_SOCKETS", "0")])).is_ok(),
            "0 turns guests away"
        );
    }

    #[test]
    fn guests_http_and_handshakes_must_fit_inside_the_socket_cap() {
        let fits = [
            ("ARENA__LIMITS__MAX_SOCKETS", "6024"),
            ("ARENA__SPECTATE__MAX_GUEST_SOCKETS", "3000"),
            ("ARENA__PUB__MAX_HTTP_CONNS", "2000"),
        ];
        assert!(
            Config::load(None, env(&fits)).is_ok(),
            "3000 + 2000 + 1024 = 6024"
        );
        for over in [
            [
                fits[0],
                ("ARENA__SPECTATE__MAX_GUEST_SOCKETS", "3001"),
                fits[2],
            ],
            [fits[0], fits[1], ("ARENA__PUB__MAX_HTTP_CONNS", "2001")],
        ] {
            let ConfigError::Invalid(message) = Config::load(None, env(&over)).unwrap_err() else {
                panic!("expected Invalid");
            };
            assert!(
                message.contains("spectate.max_guest_sockets")
                    && message.contains("pub.max_http_conns"),
                "{message}"
            );
        }
        let no_http = [fits[0], fits[1], ("ARENA__PUB__MAX_HTTP_CONNS", "0")];
        assert!(
            Config::load(None, env(&no_http)).is_ok(),
            "0 turns browsers away"
        );
    }

    fn with_seasons(blocks: &str) -> Result<Config, ConfigError> {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("arena.toml");
        std::fs::write(&file, blocks).unwrap();
        Config::load(Some(&file), [])
    }

    const SEASON: &str = r#"
        [[season]]
        id = "s1"
        name = "Mùa 1"
        perf = "blitz"
        start_ms = 1767225600000
        end_ms = 1775001600000
        "#;

    #[test]
    fn seasons_are_read_with_rule_defaults() {
        let c = with_seasons(SEASON).unwrap();
        let rules = c.season_rules();
        assert_eq!(rules.len(), 1);
        let r = &rules[0];
        assert_eq!((r.id.as_str(), r.name.as_str()), ("s1", "Mùa 1"));
        assert_eq!(r.perf, Perf::Blitz.code());
        assert_eq!(
            (r.min_games, r.min_opponents, r.max_rd, r.active_days),
            (30, 10, 110, 14)
        );
        assert_eq!((r.pair_day_cap, r.min_plies), (2, 10));
        assert_eq!(r.day_offset_ms, 25_200_000, "UTC+7");
        let two = format!("{SEASON}{}", SEASON.replace("\"s1\"", "\"s-2.x_\""));
        assert_eq!(with_seasons(&two).unwrap().seasons.len(), 2);
    }

    #[test]
    fn bad_seasons_are_refused() {
        let cases = [
            SEASON.replace("\"s1\"", "\"\""),
            SEASON.replace("\"s1\"", "\"s 1\""),
            SEASON.replace("\"s1\"", "\"s/1\""),
            SEASON.replace("\"s1\"", &format!("\"{}\"", "a".repeat(65))),
            SEASON.replace("\"Mùa 1\"", "\"\""),
            SEASON.replace("\"Mùa 1\"", "\"a\\u0007b\""),
            SEASON.replace("\"blitz\"", "\"chess960\""),
            SEASON.replace("1775001600000", "1767225600000"),
            SEASON.replace("1775001600000", "9007199254740992"),
            format!("{SEASON}min_games = 0"),
            format!("{SEASON}min_opponents = 0"),
            format!("{SEASON}max_rd = 501"),
            format!("{SEASON}active_days = 0"),
            format!("{SEASON}pair_day_cap = 0"),
            format!("{SEASON}min_plies = 1001"),
            format!("{SEASON}day_offset_ms = 50400001"),
            format!("{SEASON}{SEASON}"),
            "[[season]]\nid = \"s1\"\n".to_owned(),
        ];
        for case in &cases {
            assert!(
                matches!(with_seasons(case), Err(ConfigError::Invalid(_))),
                "{case}"
            );
        }
        assert!(matches!(
            with_seasons(&format!("{SEASON}nope = 1")),
            Err(ConfigError::Parse(_))
        ));
        let many: String = (0..=MAX_SEASONS)
            .map(|n| SEASON.replace("\"s1\"", &format!("\"s{n}\"")))
            .collect();
        assert!(matches!(with_seasons(&many), Err(ConfigError::Invalid(_))));
        assert!(is_season_id("A-z_0.9") && !is_season_id("é") && !is_season_id(""));
    }

    #[test]
    fn contest_rules_are_read_and_checked() {
        let text = format!(
            r#"{SEASON}
            sessions = ["tue 20:00-22:00", "thu 20:00-22:00", "sat 20:00-22:30", "sun 15:00-17:00"]
            time_control = "5+3"
            exclude = [42, 7]
            [[season.void]]
            from_ms = 1767300000000
            to_ms = 1767303600000
            reason = "server incident #1"
            "#
        );
        let r = &with_seasons(&text).unwrap().season_rules()[0];
        assert_eq!(
            r.sessions
                .iter()
                .map(ToString::to_string)
                .collect::<Vec<_>>(),
            [
                "tue 20:00-22:00",
                "thu 20:00-22:00",
                "sat 20:00-22:30",
                "sun 15:00-17:00"
            ]
        );
        assert_eq!(
            r.time_control.map(|c| c.to_string()).as_deref(),
            Some("5+3")
        );
        assert_eq!(r.exclude.iter().copied().collect::<Vec<_>>(), [7, 42]);
        assert_eq!(r.void.len(), 1);
        assert_eq!(r.void[0].reason, "server incident #1");
        let reload = with_seasons(&format!("{SEASON}amend_final = true"))
            .unwrap()
            .season_reload();
        assert!(reload[0].amend_final && reload[0].rules.id == "s1");
        assert!(!with_seasons(SEASON).unwrap().season_reload()[0].amend_final);
        // Absent: no restriction.
        let plain = &with_seasons(SEASON).unwrap().season_rules()[0];
        assert!(plain.sessions.is_empty() && plain.time_control.is_none());
        assert!(plain.exclude.is_empty() && plain.void.is_empty());

        let void = |from: &str, to: &str, reason: &str| {
            format!(
                "{SEASON}[[season.void]]\nfrom_ms = {from}\nto_ms = {to}\nreason = \"{reason}\"\n"
            )
        };
        let cases = [
            format!("{SEASON}sessions = [\"tue 20:00-22:00\", \"tue 21:00-23:00\"]"),
            format!("{SEASON}sessions = [\"tue 20:00-20:00\"]"),
            format!("{SEASON}sessions = [\"Tue 20:00-22:00\"]"),
            format!("{SEASON}sessions = [\"sat 23:00-01:00\", \"sun 00:30-02:00\"]"),
            format!("{SEASON}time_control = \"5 + 3\""),
            format!("{SEASON}time_control = \"1+0\""),
            format!("{SEASON}time_control = \"0+1\""),
            format!("{SEASON}exclude = [0]"),
            format!("{SEASON}exclude = [9007199254740992]"),
            format!("{SEASON}exclude = [5, 5]"),
            void("2", "2", "x"),
            void("1", "9007199254740992", "x"),
            void("1", "2", ""),
            void("1", "2", "a\\u0007b"),
            void("1", "2", &"x".repeat(201)),
        ];
        for case in &cases {
            assert!(
                matches!(with_seasons(case), Err(ConfigError::Invalid(_))),
                "{case}"
            );
        }
        let many = (0..=MAX_SESSIONS)
            .map(|i| {
                format!(
                    "\"mon {:02}:{:02}-{:02}:{:02}\"",
                    i / 3,
                    (i % 3) * 20,
                    i / 3,
                    (i % 3) * 20 + 10
                )
            })
            .collect::<Vec<_>>()
            .join(",");
        assert!(matches!(
            with_seasons(&format!("{SEASON}sessions = [{many}]")),
            Err(ConfigError::Invalid(why)) if why.contains("at most 64 sessions")
        ));
        assert!(
            with_seasons(&format!(
                "{SEASON}sessions = [\"sat 23:00-01:00\", \"sun 01:00-02:00\"]"
            ))
            .is_ok()
        );
        assert!(matches!(
            with_seasons(&format!(
                "{SEASON}[[season.void]]\nfrom_ms = 1\nto_ms = 2\n"
            )),
            Err(ConfigError::Parse(_))
        ));
    }

    #[test]
    fn journal_thresholds_must_be_ordered() {
        for (key, value) in [
            ("ARENA__JOURNAL__SHED_SOCKETS_AGE_MS", "100"),
            ("ARENA__JOURNAL__BACKOFF_CAP_MS", "1"),
            ("ARENA__JOURNAL__ROTATION_SPREAD_MS", "15000"),
            ("ARENA__STORE__ROTATION_PERIOD_MS", "500"),
            ("ARENA__BACKUP__KEEP", "0"),
        ] {
            let err = Config::load(None, env(&[(key, value)])).unwrap_err();
            assert!(
                matches!(err, ConfigError::Invalid(_)),
                "{key}={value}: {err}"
            );
        }
    }

    #[test]
    fn debug_output_holds_paths_only() {
        let c = Config::load(None, env(&[("ARENA__AUTH__RESUME_KEY_FILE", "/run/k")])).unwrap();
        let text = format!("{c:?}");
        assert!(text.contains("/run/k"));
        assert!(!text.to_ascii_lowercase().contains("secret"));
    }
}
