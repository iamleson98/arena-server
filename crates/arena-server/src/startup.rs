//! Start and stop of the whole server over the real store (`docs/ARCHITECTURE.md` §6, §8.1).
//!
//! # Start order ([`recover_and_start`])
//!
//! 1. lock and open the store (`Store::open`: one instance per database), read the journal
//!    (`Reader::recover`);
//! 2. resume the game id generator past every id in the database;
//! 3. start the shards (no listener yet) and give each its recoveries: `ExpectRecoveries { count }`,
//!    then every `Recover`; wait until every outcome is known;
//! 4. repair the games whose `End` was journaled but never archived (`needs_archive`);
//! 5. start the journal driver: the recovery's snapshots and the aborted games (refused or
//!    failed recoveries arrive as `Ended` plus an `End` record) go through the normal path;
//!    wait until all of it is durable;
//! 6. only then the lobby, rotation, the TRUNCATE checkpoints, the backup timer and the
//!    listener start, and the server becomes ready. The lobby's index of users in a live game
//!    ([`LiveSet`]) is filled with the recovered games before any of this, so a recovered player
//!    is refused a second game and admitted while the server sheds. Recovered players come back through the normal ticket or resume
//!    path.
//!
//! # Stop ([`Running::shutdown`])
//!
//! The lobby stops first (no game is created during a drain), then `Server::shutdown` (drain,
//! `reconnect` frames, shards snapshot and stop) while the driver keeps writing, then the driver's final flush of every buffer and a TRUNCATE checkpoint.
//!
//! # Failure ([`Running::emergency_stop`])
//!
//! A core task that dies makes the binary mark the server unready, flush best effort and exit
//! non-zero (`crate::supervisor`).

use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use arena_core::ids::GameIdGen;
use arena_store::{
    CheckpointHandle, CheckpointKind, CheckpointStats, Checkpointer, EndedGame, ErrorClass, Reader,
    RecoveredGame, Store, StoreConfig, StoreError, Writer,
};
use thiserror::Error;
use tokio::net::TcpListener;
use tokio::task::JoinHandle;
use tokio::time::{Instant, sleep};

use crate::auth::Auth;
use crate::backup::{self, BackupHandle, BackupParams};
use crate::config::{Config, ConfigError};
use crate::conn::LiveGames;
use crate::driver::{self, DriverConfig, DriverDeps, DriverHandle};
use crate::expose;
use crate::journal_double::{CommitDouble, commit_all};
use crate::lobby::{self, LiveSet, LobbyDeps, LobbyStats, LobbyTask};
use crate::registry::NoticeHandler;
use crate::rotate::ShardLink;
use crate::server::Server;
use crate::shard::{Input, Notice, PlayerInit, RecoverIn, shard_of};
use crate::store_metrics::StoreMetrics;
use crate::supervisor::{Failures, Supervisor};
use crate::tls::TlsState;

/// Longest wait for the shards to answer every recovery.
const RECOVERY_TIMEOUT: Duration = Duration::from_secs(120);
/// Longest wait for the start-up journal records (snapshots, aborted games) to be durable.
const DURABLE_TIMEOUT: Duration = Duration::from_secs(60);
/// Attempts of the `needs_archive` repair before the start fails (systemd restarts it).
const REPAIR_ATTEMPTS: u32 = 10;

#[derive(Debug, Error)]
pub enum StartError {
    #[error(transparent)]
    Config(#[from] ConfigError),
    #[error("store: {0}")]
    Store(#[from] StoreError),
    #[error("io: {0}")]
    Io(#[from] std::io::Error),
    #[error("a shard did not answer its recoveries within {0:?}")]
    RecoveryTimeout(Duration),
    #[error("the start-up journal records were not durable within {0:?}")]
    NotDurable(Duration),
}

/// Where games are persisted.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum JournalMode {
    /// The SQLite store (production).
    Store,
    /// The in-memory test double: nothing is persisted. Only with `--dev-memory-journal` or
    /// `dev.memory_journal = true`.
    Memory,
}

impl JournalMode {
    pub fn select(config: &Config, cli_flag: bool) -> Self {
        if config.allows_memory_journal(cli_flag) {
            Self::Memory
        } else {
            Self::Store
        }
    }
}

/// What start needs besides the configuration.
pub struct StartParams {
    pub auth: Arc<Auth>,
    pub tls: Arc<TlsState>,
    /// The bound WebSocket listener; it accepts nothing until recovery is complete.
    pub listener: TcpListener,
    /// An extra observer of the shards' notices. The lobby handles `Ended`, refusals and
    /// recoveries itself and calls this afterwards with every notice.
    pub notices: NoticeHandler,
}

enum Journal {
    Store(Box<StoreRun>),
    Memory(CommitDouble),
}

struct StoreRun {
    cfg: StoreConfig,
    driver: DriverHandle,
    checkpoint: Arc<CheckpointHandle>,
    backup: Option<BackupHandle>,
    watchdog: JoinHandle<()>,
}

/// The running server and what the lobby and REST of slice 7b build on.
pub struct Running {
    pub server: Server,
    /// Issues game ids. Shared with the lobby; resumed past every id in the database.
    pub id_gen: Arc<Mutex<GameIdGen>>,
    /// Users in a live game (the lobby's index, also behind `GET /api/v1/live`).
    pub live: Arc<LiveSet>,
    /// Lobby gauges and counters.
    pub lobby_stats: Arc<LobbyStats>,
    /// The read side of the store (REST, profiles); `None` with the in-memory journal.
    pub reader: Option<Arc<Reader>>,
    /// Driver, rotation, backup and checkpoint series; `None` with the in-memory journal.
    pub store_metrics: Option<Arc<StoreMetrics>>,
    failures: Failures,
    supervisor: Supervisor,
    journal: Journal,
    lobby: LobbyTask,
}

/// What a stop left undone (all zero and `true` on a clean stop).
#[derive(Debug, Default)]
pub struct ShutdownReport {
    /// Journal records the final flush could not write.
    pub lost_records: usize,
    /// The final TRUNCATE checkpoint ran without finding the database busy.
    pub checkpointed: bool,
    pub error: Option<String>,
}

impl Running {
    /// Resolves with the first core task that ended outside an orderly stop.
    pub async fn core_failure(&mut self) -> crate::supervisor::CoreExit {
        self.failures.next().await
    }

    /// The Prometheus exposition as a closure the admin listener can own.
    pub fn metrics_renderer(&self) -> crate::admin::Render {
        let ctx = Arc::clone(&self.server.ctx);
        let shards = self.server.journals();
        let store = self.store_metrics.clone();
        let lobby = Arc::clone(&self.lobby_stats);
        Arc::new(move || expose::render(&ctx, &shards, store.as_deref(), Some(&lobby)))
    }

    /// Orderly stop; see the module docs.
    pub async fn shutdown(self) -> ShutdownReport {
        let Self {
            server,
            journal,
            supervisor,
            lobby,
            ..
        } = self;
        supervisor.begin_shutdown();
        lobby.stop().await;
        let mut report = ShutdownReport::default();
        let run = match journal {
            Journal::Memory(double) => {
                let journals = server.shutdown().await;
                commit_all(&journals);
                double.stop().await;
                report.checkpointed = true;
                return report;
            }
            Journal::Store(run) => run,
        };
        if let Some(backup) = run.backup {
            backup.stop().await;
        }
        run.watchdog.abort();
        // The driver keeps writing while the server drains: the shards' last snapshots and the
        // `end` frames waiting for their commit.
        let _ = server.shutdown().await;
        match run.driver.stop().await {
            Ok(exit) => {
                report.lost_records = exit.lost_records;
                drop(exit.writer);
            }
            Err(error) => report.error = Some(error.to_string()),
        }
        if let Ok(handle) = Arc::try_unwrap(run.checkpoint) {
            handle.shutdown().await;
        }
        report.checkpointed = final_truncate(&run.cfg).await;
        report
    }

    /// A core task died: not ready, one best-effort flush, no drain (the process exits
    /// non-zero right after and systemd restarts it; recovery does the rest).
    pub async fn emergency_stop(self, budget: Duration) {
        self.supervisor.begin_shutdown();
        self.server.ctx.admission.set_unready(true);
        self.lobby.abort();
        if let Journal::Store(run) = self.journal {
            let _ = tokio::time::timeout(budget, run.driver.stop()).await;
        }
    }
}

/// The lobby's shared parts, made before the server so the shards' notice handler can use them.
struct LobbyParts {
    live: Arc<LiveSet>,
    stats: Arc<LobbyStats>,
    handle: lobby::LobbyHandle,
    rx: tokio::sync::mpsc::Receiver<lobby::LobbyMsg>,
    notices: NoticeHandler,
}

impl LobbyParts {
    fn new(config: &Config, observer: NoticeHandler) -> Self {
        let live = Arc::new(LiveSet::default());
        let stats = Arc::new(LobbyStats::default());
        let (handle, rx) = lobby::channel(config.lobby.queue, Arc::clone(&stats));
        let notices = lobby::notice_handler(Arc::clone(&live), handle.sender(), observer);
        Self {
            live,
            stats,
            handle,
            rx,
            notices,
        }
    }

    /// Connects the sockets to the lobby and starts its task.
    fn spawn(
        self,
        config: &Config,
        server: &Server,
        ids: &Arc<Mutex<GameIdGen>>,
        reader: Option<Arc<Reader>>,
        supervisor: &Supervisor,
    ) -> LobbyTask {
        let _ = server.ctx.lobby.set(self.handle);
        lobby::spawn(
            LobbyDeps {
                cfg: config.lobby.clone(),
                live: self.live,
                ids: Arc::clone(ids),
                stats: self.stats,
                ctx: Arc::clone(&server.ctx),
                reader,
            },
            self.rx,
            supervisor.guard("lobby"),
        )
    }
}

/// Starts the in-memory journal double. Development only. The lobby works (ratings are the
/// tickets' hints); there is no REST API without a store.
pub fn start_memory(config: &Config, params: StartParams) -> Result<Running, StartError> {
    let (supervisor, failures) = Supervisor::new();
    let parts = LobbyParts::new(config, params.notices);
    let (live, stats) = (Arc::clone(&parts.live), Arc::clone(&parts.stats));
    let mut server = Server::start_shards(
        config,
        params.auth,
        params.tls,
        Arc::clone(&parts.notices),
        Arc::clone(&live) as Arc<dyn LiveGames>,
        &supervisor,
    )?;
    let double = CommitDouble::spawn(server.journals(), Duration::from_millis(5));
    let id_gen = Arc::new(Mutex::new(GameIdGen::new(config.store.game_id_key)));
    let lobby = parts.spawn(config, &server, &id_gen, None, &supervisor);
    server.serve(params.listener)?;
    Ok(Running {
        server,
        id_gen,
        live,
        lobby_stats: stats,
        reader: None,
        store_metrics: None,
        failures,
        supervisor,
        journal: Journal::Memory(double),
        lobby,
    })
}

/// Opens the store, recovers every live game into the shards and starts the server; see the
/// module docs for the order.
pub async fn recover_and_start(
    config: &Config,
    params: StartParams,
) -> Result<Running, StartError> {
    config.validate_store_path()?;
    let store_cfg = config.store_config();
    let (supervisor, failures) = Supervisor::new();

    let Store {
        writer,
        reader,
        checkpointer,
    } = Store::open(&store_cfg).await?;
    let reader = Arc::new(reader);
    let recovery = reader.recover().await?;
    let key = config.store.game_id_key;
    let id_gen = match recovery.max_game_id {
        Some(max) => GameIdGen::resume(key, max),
        None => GameIdGen::new(key),
    };
    tracing::info!(
        live = recovery.games.len(),
        needs_archive = recovery.needs_archive.len(),
        rows = recovery.stats.rows,
        bad_rows = recovery.stats.bad_rows,
        orphans = recovery.stats.orphans,
        gaps = recovery.stats.gaps,
        stale_snapshots = recovery.stats.stale_snapshots,
        unrepairable = recovery.stats.unrepairable,
        "journal read"
    );

    let outcomes = Arc::new(AtomicUsize::new(0));
    let parts = LobbyParts::new(config, params.notices);
    let (live, stats) = (Arc::clone(&parts.live), Arc::clone(&parts.stats));
    let notices = counting(Arc::clone(&parts.notices), Arc::clone(&outcomes));
    let mut server = Server::start_shards(
        config,
        params.auth,
        params.tls,
        notices,
        Arc::clone(&live) as Arc<dyn LiveGames>,
        &supervisor,
    )?;
    server.ctx.admission.set_unready(true);

    let metrics = StoreMetrics::new(checkpointer.stats());
    let recovered = recovery.games.len();
    metrics
        .start_recovered_games
        .store(recovered as u64, Ordering::Relaxed);
    let sent = send_recoveries(&server, &reader, &live, recovery.games).await?;
    wait_outcomes(&server, &outcomes, sent).await?;

    let mut writer = writer;
    let repaired = recovery.needs_archive.len();
    repair_needs_archive(&mut writer, &recovery.needs_archive).await?;
    metrics
        .start_repaired_games
        .store(repaired as u64, Ordering::Relaxed);

    let driver = driver::spawn(
        writer,
        DriverConfig::from_config(config),
        DriverDeps {
            shards: server
                .shards
                .iter()
                .map(|s| ShardLink {
                    tx: s.tx.clone(),
                    shared: Arc::clone(&s.shared),
                })
                .collect(),
            admission: Arc::clone(&server.ctx.admission),
            metrics: Arc::clone(&metrics),
            flush_wake: Arc::clone(&server.flush_wake),
            supervisor: supervisor.clone(),
        },
    );
    wait_durable(&server).await?;
    driver.enable_rotation();

    let checkpoint = Arc::new(checkpointer.spawn());
    let watchdog = tokio::spawn(watch_checkpointer(
        checkpoint.stats().clone(),
        store_cfg.checkpoint.passive_every,
        supervisor.clone(),
    ));
    let backup = match &config.backup.dir {
        Some(dir) => Some(backup::spawn(
            BackupParams {
                dir: dir.clone(),
                interval: Duration::from_secs(config.backup.interval_s),
                keep: config.backup.keep as usize,
            },
            Arc::clone(&reader),
            Arc::clone(&checkpoint),
            Arc::clone(&metrics),
            supervisor.guard("backup"),
        )?),
        None => None,
    };

    let id_gen = Arc::new(Mutex::new(id_gen));
    let lobby = parts.spawn(
        config,
        &server,
        &id_gen,
        Some(Arc::clone(&reader)),
        &supervisor,
    );
    server.serve(params.listener)?;
    server.ctx.admission.set_unready(false);
    tracing::info!(
        recovered,
        repaired,
        ws = %server.local_addr(),
        "recovery complete; accepting connections"
    );
    Ok(Running {
        server,
        id_gen,
        live,
        lobby_stats: stats,
        reader: Some(reader),
        store_metrics: Some(metrics),
        failures,
        supervisor,
        journal: Journal::Store(Box::new(StoreRun {
            cfg: store_cfg,
            driver,
            checkpoint,
            backup,
            watchdog,
        })),
        lobby,
    })
}

/// Wraps the lobby's handler: every recovery outcome is counted before it is forwarded.
fn counting(inner: NoticeHandler, outcomes: Arc<AtomicUsize>) -> NoticeHandler {
    Arc::new(move |notice| {
        if matches!(
            notice,
            Notice::Recovered { .. } | Notice::RecoverRefused { .. } | Notice::RecoverFailed { .. }
        ) {
            outcomes.fetch_add(1, Ordering::AcqRel);
        }
        inner(notice);
    })
}

/// A player as the journal knows it: the id (names are not journaled; a reconnecting player's
/// ticket carries the name) and the stored rating.
async fn player(reader: &Reader, user: u64, perf: u8) -> PlayerInit {
    let rating = match reader.rating(user, perf).await {
        Ok(Some(rating)) => rating.display(),
        Ok(None) => 1500,
        Err(error) => {
            tracing::warn!(%error, "rating lookup failed during recovery; using 1500");
            1500
        }
    };
    PlayerInit {
        name: user.to_string().into(),
        rating,
        conn: None,
    }
}

/// Announces and sends every recovery; returns how many were sent.
async fn send_recoveries(
    server: &Server,
    reader: &Reader,
    live: &LiveSet,
    games: Vec<RecoveredGame>,
) -> Result<usize, StartError> {
    let count = u32::try_from(server.shards.len()).unwrap_or(u32::MAX);
    let mut per_shard: Vec<Vec<RecoverIn>> = (0..server.shards.len()).map(|_| Vec::new()).collect();
    let total = games.len();
    for game in games {
        let header = &game.snapshot.header;
        let perf = header.perf;
        let shard = shard_of(header.game_id, count) as usize;
        live.begin_recovered(header.game_id, header.white, header.black);
        let white = player(reader, header.white, perf).await;
        let black = player(reader, header.black, perf).await;
        per_shard[shard].push(RecoverIn {
            snapshot: game.snapshot,
            tail: game.tail,
            white,
            black,
        });
    }
    for (shard, recoveries) in server.shards.iter().zip(per_shard) {
        if recoveries.is_empty() {
            continue;
        }
        let announced = u32::try_from(recoveries.len()).unwrap_or(u32::MAX);
        let closed = || std::io::Error::other("a shard stopped during recovery");
        shard
            .tx
            .send(Input::ExpectRecoveries { count: announced })
            .await
            .map_err(|_| closed())?;
        for recovery in recoveries {
            shard
                .tx
                .send(Input::Recover(Box::new(recovery)))
                .await
                .map_err(|_| closed())?;
        }
    }
    Ok(total)
}

async fn wait_outcomes(
    server: &Server,
    outcomes: &AtomicUsize,
    expected: usize,
) -> Result<(), StartError> {
    let deadline = Instant::now() + RECOVERY_TIMEOUT;
    loop {
        let pending: u32 = server
            .shards
            .iter()
            .map(|s| s.shared.recoveries_pending())
            .sum();
        if outcomes.load(Ordering::Acquire) >= expected && pending == 0 {
            return Ok(());
        }
        if Instant::now() >= deadline {
            return Err(StartError::RecoveryTimeout(RECOVERY_TIMEOUT));
        }
        sleep(Duration::from_millis(5)).await;
    }
}

/// Archives games whose `End` record survived but whose archive transaction did not.
async fn repair_needs_archive(writer: &mut Writer, games: &[EndedGame]) -> Result<(), StartError> {
    if games.is_empty() {
        return Ok(());
    }
    let mut delay = Duration::from_millis(100);
    for attempt in 1..=REPAIR_ATTEMPTS {
        match writer.write_batch(&[], games).await {
            Ok(info) => {
                for q in &info.quarantined {
                    tracing::error!(
                        game_id = q.game_id,
                        reason = %q.reason,
                        "a finished game cannot be archived: it can never be stored"
                    );
                }
                tracing::info!(archived = info.archived, "finished games repaired");
                return Ok(());
            }
            Err(error) if error.class() == ErrorClass::Retriable && attempt < REPAIR_ATTEMPTS => {
                tracing::warn!(%error, attempt, "repairing finished games failed, retrying");
                sleep(delay).await;
                delay = (delay * 2).min(Duration::from_secs(2));
            }
            Err(error) => return Err(error.into()),
        }
    }
    Ok(())
}

/// Waits until everything the shards journaled so far is committed.
async fn wait_durable(server: &Server) -> Result<(), StartError> {
    let deadline = Instant::now() + DURABLE_TIMEOUT;
    loop {
        let durable = server.shards.iter().all(|s| {
            let journal = &s.shared.journal;
            journal.pending_since().0 == 0 && journal.committed() >= journal.taken()
        });
        if durable {
            return Ok(());
        }
        if Instant::now() >= deadline {
            return Err(StartError::NotDurable(DURABLE_TIMEOUT));
        }
        sleep(Duration::from_millis(5)).await;
    }
}

/// The checkpoint task lives in `arena-store` and cannot hold a guard; it counts a checkpoint
/// at least every `passive_every`. A count that does not move for ten of those (at least 10 s)
/// means the task is gone: the WAL would grow without bound, so the process fails fast.
async fn watch_checkpointer(stats: Arc<CheckpointStats>, passive_every: Duration, sup: Supervisor) {
    let guard = sup.guard("checkpointer");
    let period = (passive_every * 10).max(Duration::from_secs(10));
    let count = |s: &CheckpointStats| s.passive() + s.truncate() + s.busy() + s.failures();
    let mut last = count(&stats);
    loop {
        sleep(period).await;
        let now = count(&stats);
        if now == last {
            tracing::error!("the checkpoint task has stopped counting checkpoints");
            drop(guard);
            return;
        }
        last = now;
    }
}

/// A TRUNCATE checkpoint over a fresh connection (the writer is gone), so the next start finds
/// an empty WAL. Returns whether one ran without finding the database busy.
async fn final_truncate(cfg: &StoreConfig) -> bool {
    let mut cfg = cfg.clone();
    cfg.checkpoint.truncate_above_bytes = 0;
    let Ok(mut checkpointer) = Checkpointer::open(&cfg).await else {
        return false;
    };
    let stats = checkpointer.stats();
    for _ in 0..20 {
        let busy = stats.busy();
        match checkpointer.tick(true).await {
            Ok(Some(CheckpointKind::Truncate)) if stats.busy() == busy => return true,
            Ok(Some(CheckpointKind::Passive)) if stats.wal_bytes() == 0 => return true,
            Ok(_) | Err(_) => sleep(Duration::from_millis(50)).await,
        }
    }
    false
}
