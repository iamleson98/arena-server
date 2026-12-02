//! Process configuration: a TOML file plus environment overrides (`docs/ARCHITECTURE.md` §8).
//!
//! The file holds no secrets: certificate, private key and resume key are *paths*; the key
//! material is read from those files at start and on SIGHUP and is never part of [`Config`], so
//! `{config:?}` is safe to log. Every key can be overridden from the environment as
//! `ARENA__<SECTION>__<KEY>=<value>` (double underscores separate the path, case is ignored), for
//! example `ARENA__LIMITS__PER_USER_SOCKETS=3` or `ARENA__LISTEN__WS_ADDR=0.0.0.0:9443`. A value
//! is read as a TOML scalar (integer, boolean) and falls back to a plain string. Arrays of
//! tables (the keyring) come from the file only.

use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::time::Duration;

use serde::Deserialize;
use thiserror::Error;

use crate::wire::MAX_OUTBOUND_BYTES;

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
    /// Read pool size (REST reads, recovery, backups).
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
            readers: 4,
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
                api.key_file.is_none() || archive.permits < s.readers as usize,
                "archive_answer.permits must be below store.readers while api.key_file is set: the REST API needs a reader connection of its own",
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
        match checks.iter().find(|(ok, _)| !ok) {
            Some((_, why)) => Err(ConfigError::Invalid((*why).to_owned())),
            None => Ok(()),
        }
    }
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
    fn the_archive_answer_leaves_a_reader_connection_to_the_rest_api() {
        let all = [
            ("ARENA__STORE__READERS", "4"),
            ("ARENA__ARCHIVE_ANSWER__PERMITS", "4"),
        ];
        // Without an API key nothing reads for REST: all of them may go to the archive answer.
        assert!(Config::load(None, env(&all)).is_ok());
        let with_key = [all[0], all[1], ("ARENA__API__KEY_FILE", "/run/api.key")];
        let err = Config::load(None, env(&with_key)).unwrap_err();
        let ConfigError::Invalid(message) = err else {
            panic!("expected Invalid");
        };
        assert!(message.contains("archive_answer.permits") && message.contains("store.readers"));
        let fewer = [
            ("ARENA__ARCHIVE_ANSWER__PERMITS", "3"),
            with_key[0],
            with_key[2],
        ];
        assert!(Config::load(None, env(&fewer)).is_ok());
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
