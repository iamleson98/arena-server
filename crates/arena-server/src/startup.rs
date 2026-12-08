//! Start and stop of the whole server over the real store (`docs/ARCHITECTURE.md` §6, §8.1).
//!
//! # Start order ([`recover_and_start`])
//!
//! 1. lock and open the store (`Store::open`: one instance per database), delete the bans
//!    that ended and load the others into the deny list (D-63; all of them, even past
//!    `auth.revocation_cap`, which is then logged as an error and exported as
//!    `arena_start_bans_over_cap`), read the journal (`Reader::recover`);
//! 2. resume the game id generator past every id in the database;
//! 3. start the shards (no listener yet) and give each its recoveries: `ExpectRecoveries { count }`,
//!    then every `Recover`; wait until every outcome is known;
//! 4. repair the games whose `End` was journaled but never archived (`needs_archive`);
//! 5. start the journal driver: the recovery's snapshots and the aborted games (refused or
//!    failed recoveries arrive as `Ended` plus an `End` record) go through the normal path;
//!    wait until all of it is durable;
//! 6. only then the lobby, the archive answer task (`sub` for a game that left memory), rotation,
//!    the TRUNCATE checkpoints, the backup timer and the listener start, and the server becomes ready. The lobby's index of users in a live game
//!    ([`LiveSet`]) is filled with the recovered games before any of this, so a recovered player
//!    is refused a second game and admitted while the server sheds. Recovered players come back through the normal ticket or resume
//!    path.
//!
//! # Stop ([`Running::shutdown`])
//!
//! The lobby stops first (no game is created during a drain), then `Server::shutdown` (drain,
//! `reconnect` frames, shards freeze their games and snapshot them, then stop) runs while the
//! driver keeps writing the snapshots and a backup in progress is cancelled (never awaited);
//! the archive answer task keeps answering until the sockets are closed and stops right after
//! (a `sub` it can no longer take is answered `err busy`). Then the driver's final flush of every buffer and a
//! TRUNCATE checkpoint. Anything the flush could not write (records, ended games, buffered
//! records) is reported in [`ShutdownReport::lost_records`] and the binary exits non-zero.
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

use crate::archive_answer::{self, ArchiveAnswer, ArchiveTask};
use crate::auth::Auth;
use crate::backup::{self, BackupHandle, BackupParams, StoreCopier};
use crate::config::{Config, ConfigError};
use crate::conn::{LiveGames, unix_ms};
use crate::driver::{self, BanQueue, DriverConfig, DriverDeps, DriverHandle};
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
    disk_gauge: JoinHandle<()>,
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
    /// The archive answer's queue and counters; `None` with the in-memory journal (a `sub` for
    /// a game that is not in memory is answered `err gone` at once).
    pub archive: Option<Arc<ArchiveAnswer>>,
    /// The read side of the store (REST, profiles); `None` with the in-memory journal.
    pub reader: Option<Arc<Reader>>,
    /// Driver, rotation, backup and checkpoint series; `None` with the in-memory journal.
    pub store_metrics: Option<Arc<StoreMetrics>>,
    /// The deny list's way to the store (D-63); `None` with the in-memory journal.
    pub bans: Option<BanQueue>,
    failures: Failures,
    supervisor: Supervisor,
    journal: Journal,
    lobby: LobbyTask,
    archive_task: Option<ArchiveTask>,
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
        let archive = self.archive.clone();
        let public = self.server.public().map(|p| Arc::clone(p.metrics()));
        Arc::new(move || {
            expose::render(
                &ctx,
                &shards,
                store.as_deref(),
                Some(&lobby),
                archive.as_deref(),
                public.as_deref(),
            )
        })
    }

    /// Orderly stop; see the module docs.
    pub async fn shutdown(self) -> ShutdownReport {
        let Self {
            server,
            journal,
            supervisor,
            lobby,
            archive_task,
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
        let mut run = run;
        run.watchdog.abort();
        run.disk_gauge.abort();
        // The driver keeps writing while the server drains: the shards' last snapshots, and the
        // `End` of a game whose result was decided before its shard froze (a command stepped
        // before `Input::Drain`, or a flag settled by it: the socket layer's `reconnect` goes out
        // before the shards drain). Its `end` frame is released when that commit lands, if the
        // socket is still open; otherwise the archive answers the client's next `sub`. A backup
        // copy in progress is cancelled, not awaited: it must not delay the stop (the next copy
        // removes its `.partial`).
        let backup = run.backup.take();
        let stop_backup = async {
            if let Some(backup) = backup {
                backup.stop().await;
            }
        };
        let _ = tokio::join!(stop_backup, server.shutdown());
        if let Some(task) = archive_task {
            task.stop().await;
        }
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
    /// non-zero right after and systemd restarts it; recovery does the rest). The flush runs
    /// under a timeout on purpose (D-34): the process exits right after, so a driver stuck in a
    /// store call is simply abandoned; it is the one place where a writer call may be
    /// cancelled.
    pub async fn emergency_stop(self, budget: Duration) {
        self.supervisor.begin_shutdown();
        self.server.ctx.admission.set_unready(true);
        self.lobby.abort();
        if let Some(task) = &self.archive_task {
            task.abort();
        }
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
        let notices = lobby::notice_handler(
            Arc::clone(&live),
            handle.sender(),
            Arc::clone(&stats),
            observer,
        );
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
        false,
        &supervisor,
    )?;
    let double = CommitDouble::spawn(server.journals(), Duration::from_millis(5));
    let id_gen = Arc::new(Mutex::new(GameIdGen::new(config.store.game_id_key)));
    let lobby = parts.spawn(config, &server, &id_gen, None, &supervisor);
    server.serve(params.listener, None)?;
    Ok(Running {
        server,
        id_gen,
        live,
        lobby_stats: stats,
        archive: None,
        reader: None,
        store_metrics: None,
        bans: None,
        failures,
        supervisor,
        journal: Journal::Memory(double),
        lobby,
        archive_task: None,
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
        mut writer,
        reader,
        checkpointer,
    } = Store::open(&store_cfg).await?;
    let reader = Arc::new(reader);
    let metrics = StoreMetrics::new(checkpointer.stats());
    load_bans(&mut writer, &reader, &params.auth, &metrics).await?;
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
    let (archive, archive_rx) = ArchiveAnswer::new(config.archive_answer.queue);
    let parts = LobbyParts::new(config, archive.notice_handler(params.notices));
    let (live, stats) = (Arc::clone(&parts.live), Arc::clone(&parts.stats));
    let notices = counting(Arc::clone(&parts.notices), Arc::clone(&outcomes));
    let mut server = Server::start_shards(
        config,
        params.auth,
        params.tls,
        notices,
        Arc::clone(&live) as Arc<dyn LiveGames>,
        true,
        &supervisor,
    )?;
    server.ctx.admission.set_unready(true);
    archive.attach(Arc::clone(&server.ctx.registry) as Arc<dyn archive_answer::Frames>);

    let recovered = recovery.games.len();
    metrics
        .start_recovered_games
        .store(recovered as u64, Ordering::Relaxed);
    let sent = send_recoveries(&server, &reader, &live, recovery.games).await?;
    wait_outcomes(&server, &outcomes, sent).await?;

    let repaired = recovery.needs_archive.len();
    repair_needs_archive(&mut writer, &recovery.needs_archive).await?;
    metrics
        .start_repaired_games
        .store(repaired as u64, Ordering::Relaxed);

    let (bans, ban_writes) = driver::ban_queue();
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
            registry: Arc::clone(&server.ctx.registry),
            backlog: Arc::clone(&server.backlog),
            bans: ban_writes,
        },
    );
    wait_durable(&server).await?;
    driver.enable_rotation();

    let checkpoint = Arc::new(checkpointer.spawn());
    let watchdog = tokio::spawn(watch_checkpointer(
        checkpoint.stats().clone(),
        store_cfg.checkpoint.passive_every,
        config.store.checkpoint_failed_periods,
        Arc::clone(&metrics),
        supervisor.clone(),
    ));
    let db_dir = config
        .store
        .path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .map_or_else(
            || std::path::PathBuf::from("."),
            std::path::Path::to_path_buf,
        );
    let disk_gauge = backup::spawn_disk_gauge(db_dir, Arc::clone(&metrics));
    let backup = match &config.backup.dir {
        Some(dir) => Some(backup::spawn(
            BackupParams {
                dir: dir.clone(),
                interval: Duration::from_secs(config.backup.interval_s),
                keep: config.backup.keep as usize,
                db_path: config.store.path.clone(),
                min_free_bytes: config.backup.min_free_bytes,
            },
            StoreCopier {
                reader: Arc::clone(&reader),
                checkpoint: Arc::clone(&checkpoint),
            },
            Arc::clone(&metrics),
            supervisor.guard("backup"),
        )?),
        None => None,
    };

    let archive_task = archive_answer::spawn(
        Arc::clone(&reader),
        Arc::clone(&archive),
        archive_rx,
        config.archive_answer.permits,
        supervisor.guard("archive-answer"),
    );
    let id_gen = Arc::new(Mutex::new(id_gen));
    let lobby = parts.spawn(
        config,
        &server,
        &id_gen,
        Some(Arc::clone(&reader)),
        &supervisor,
    );
    server.serve(params.listener, Some(Arc::clone(&reader)))?;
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
        archive: Some(archive),
        reader: Some(reader),
        store_metrics: Some(metrics),
        bans: Some(bans),
        failures,
        supervisor,
        journal: Journal::Store(Box::new(StoreRun {
            cfg: store_cfg,
            driver,
            checkpoint,
            backup,
            watchdog,
            disk_gauge,
        })),
        lobby,
        archive_task: Some(archive_task),
    })
}

/// Deletes the stored bans that ended and puts the others on the deny list (D-63), before any
/// socket is accepted. Every stored ban is loaded, even past `auth.revocation_cap`: a ban is
/// never dropped; the excess is logged as an error and exported
/// (`arena_start_bans_over_cap`), and new bans are refused until the list is below the cap.
async fn load_bans(
    writer: &mut Writer,
    reader: &Reader,
    auth: &Auth,
    metrics: &StoreMetrics,
) -> Result<(), StartError> {
    let now = unix_ms();
    let pruned = writer.prune_bans(now).await?;
    let bans = reader.bans(now).await?;
    let list = auth.revocations();
    for &(user, until_ms) in &bans {
        list.load(user, until_ms, now);
    }
    let over = list.len().saturating_sub(list.cap());
    metrics
        .start_bans_over_cap
        .store(over as u64, Ordering::Relaxed);
    if over > 0 {
        tracing::error!(
            loaded = bans.len(),
            cap = list.cap(),
            over,
            "the store holds more bans in force than auth.revocation_cap: all of them are \
             enforced, but new bans are refused until bans end or are lifted; raise the cap"
        );
    }
    tracing::info!(loaded = bans.len(), pruned, "deny list read from the store");
    Ok(())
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

/// What the checkpoint watchdog saw in one period.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct CheckpointSample {
    /// Completed PASSIVE and TRUNCATE checkpoints (a busy TRUNCATE is not progress).
    completed: u64,
    busy: u64,
    failures: u64,
}

impl CheckpointSample {
    fn of(stats: &CheckpointStats) -> Self {
        Self {
            completed: stats.passive() + stats.truncate(),
            busy: stats.busy(),
            failures: stats.failures(),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Verdict {
    Healthy,
    /// No checkpoint completed (busy or failing) for this many periods; not yet fatal.
    Stalled(u32),
    /// The task is gone, or it has failed for the configured number of periods in a row.
    Dead,
}

/// Judges the checkpoint task once per period from its counters. Only completed checkpoints are
/// progress: a task that fails (or is held busy) on every attempt moves its counters too, and the
/// WAL would grow without bound while it looks alive. `failed_limit` periods in a row with
/// failures and no completed checkpoint, or a period in which nothing moved at all, are fatal;
/// a period that is only busy raises the stall gauge (a long reader, not a dead task).
struct CheckpointWatch {
    last: CheckpointSample,
    failing_periods: u32,
    stalled_periods: u32,
    failed_limit: u32,
}

impl CheckpointWatch {
    fn new(first: CheckpointSample, failed_limit: u32) -> Self {
        Self {
            last: first,
            failing_periods: 0,
            stalled_periods: 0,
            failed_limit: failed_limit.max(1),
        }
    }

    fn observe(&mut self, now: CheckpointSample) -> Verdict {
        let last = std::mem::replace(&mut self.last, now);
        if now.completed > last.completed {
            self.failing_periods = 0;
            self.stalled_periods = 0;
            return Verdict::Healthy;
        }
        if now.busy == last.busy && now.failures == last.failures {
            return Verdict::Dead;
        }
        self.stalled_periods += 1;
        if now.failures > last.failures {
            self.failing_periods += 1;
            if self.failing_periods >= self.failed_limit {
                return Verdict::Dead;
            }
        } else {
            self.failing_periods = 0;
        }
        Verdict::Stalled(self.stalled_periods)
    }
}

/// The checkpoint task lives in `arena-store` and cannot hold a guard; it counts something at
/// least every `passive_every`. Judged once per period of ten of those (at least 10 s) by
/// [`CheckpointWatch`]; a dead verdict fails the process fast (the WAL would grow without bound).
async fn watch_checkpointer(
    stats: Arc<CheckpointStats>,
    passive_every: Duration,
    failed_periods: u32,
    metrics: Arc<StoreMetrics>,
    sup: Supervisor,
) {
    let guard = sup.guard("checkpointer");
    let period = (passive_every * 10).max(Duration::from_secs(10));
    let mut watch = CheckpointWatch::new(CheckpointSample::of(&stats), failed_periods);
    loop {
        sleep(period).await;
        match watch.observe(CheckpointSample::of(&stats)) {
            Verdict::Healthy => metrics
                .checkpoint_stalled_periods
                .store(0, Ordering::Relaxed),
            Verdict::Stalled(n) => {
                metrics
                    .checkpoint_stalled_periods
                    .store(u64::from(n), Ordering::Relaxed);
                tracing::error!(
                    stalled_periods = n,
                    wal_bytes = stats.wal_bytes(),
                    "no checkpoint completed in the last period (a long reader, or failing \
                     checkpoints): the WAL is growing"
                );
            }
            Verdict::Dead => {
                tracing::error!(
                    "the checkpoint task has stopped or keeps failing without completing a \
                     checkpoint"
                );
                drop(guard);
                return;
            }
        }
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

#[cfg(test)]
mod tests {
    use super::*;

    fn sample(completed: u64, busy: u64, failures: u64) -> CheckpointSample {
        CheckpointSample {
            completed,
            busy,
            failures,
        }
    }

    #[test]
    fn a_completed_checkpoint_is_progress_and_a_silent_task_is_dead() {
        let mut w = CheckpointWatch::new(sample(10, 0, 0), 3);
        assert_eq!(w.observe(sample(20, 0, 0)), Verdict::Healthy);
        assert_eq!(w.observe(sample(20, 0, 0)), Verdict::Dead, "nothing moved");
    }

    #[test]
    fn failures_without_a_completed_checkpoint_are_fatal_after_the_limit() {
        let mut w = CheckpointWatch::new(sample(10, 0, 0), 3);
        assert_eq!(w.observe(sample(10, 0, 5)), Verdict::Stalled(1));
        assert_eq!(w.observe(sample(10, 0, 10)), Verdict::Stalled(2));
        assert_eq!(w.observe(sample(10, 0, 15)), Verdict::Dead);
    }

    #[test]
    fn a_completed_checkpoint_resets_the_failure_run() {
        let mut w = CheckpointWatch::new(sample(10, 0, 0), 3);
        assert_eq!(w.observe(sample(10, 0, 5)), Verdict::Stalled(1));
        assert_eq!(w.observe(sample(12, 0, 9)), Verdict::Healthy);
        assert_eq!(w.observe(sample(12, 0, 14)), Verdict::Stalled(1));
        assert_eq!(w.observe(sample(12, 0, 19)), Verdict::Stalled(2));
    }

    #[test]
    fn a_busy_truncate_only_raises_the_stall_gauge() {
        let mut w = CheckpointWatch::new(sample(10, 0, 0), 2);
        for n in 1..=10 {
            assert_eq!(w.observe(sample(10, n * 50, 0)), Verdict::Stalled(n as u32));
        }
        assert_eq!(w.observe(sample(11, 600, 0)), Verdict::Healthy);
    }
}
