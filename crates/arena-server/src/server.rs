//! Assembles the in-process server: game shard runners, the socket registry and its sweepers, the
//! WebSocket accept loop, and the orderly shutdown (`docs/ARCHITECTURE.md` §9).
//!
//! # Plug-in points
//!
//! * **Lobby (slice 7b)** creates games with `Server::shard_for(game_id).tx.send(Input::CreateGame
//!   ..)`, putting `Registry::newest_conn(user)` into `PlayerInit::conn`; it learns the outcome
//!   from the [`NoticeHandler`] given to [`Server::start`]. It also implements [`LiveGames`]
//!   (does this user hold a live game?) and passes it to [`Server::start_with`]: while the
//!   server sheds load only sockets of such users are admitted.
//! * **Store (`crate::driver`, `crate::startup`)** takes each `ShardHandle::shared.journal`
//!   (`take`, write, `commit(mark)`), announces each shard's recoveries
//!   (`Input::ExpectRecoveries { count }`, then every `Input::Recover`), starts no rotation
//!   pass until `Shared::recoveries_pending()` is zero for every shard, and drives
//!   `Input::Snapshot` passes. The listener opens last: [`Server::start_shards`] builds the
//!   shards without one and [`Server::serve`] starts the accept loop.
//! * **Shedding** is set by the driver from `journal_age` and from store failures:
//!   `Admission::set_shed_games` (new seeks and challenges get `err busy`) and
//!   `Admission::set_shedding` (new sockets of users without a live game get 4503).
//! * **Deny list (admin route)** calls `ctx.revoke_user(user, until_ms)` and
//!   `ctx.clear_revocation(user)`.
//! * **Metrics** read [`Metrics::visit`] (`ctx.metrics`) and the per-shard `Shared::metrics()`.
//! * **Supervision**: every long-lived task holds a [`CoreGuard`](crate::supervisor::CoreGuard).
//! * **Public surfaces** (D-52, D-54, D-55): [`Server::serve`] builds the viewer and `/pub/v1`
//!   router and starts the public tasks (leaderboard refresh, season folds, bucket pruning) next
//!   to the accept loop; they stop with it.

use std::net::SocketAddr;
use std::sync::{Arc, OnceLock};
use std::time::Duration;

use arena_core::season::SeasonRules;
use arena_store::Reader;

use tokio::net::TcpListener;
use tokio::sync::{Notify, mpsc, watch};
use tokio::task::JoinHandle;
use tokio::time::{MissedTickBehavior, interval_at, sleep, timeout};

use crate::admission::Admission;
use crate::auth::Auth;
use crate::close::CloseReason;
use crate::config::{Config, PubSection};
use crate::conn::{ConnCtx, LiveGames, NoLiveGames, unix_ms};
use crate::driver::ArchiveBacklog;
use crate::metrics::Metrics;
use crate::public::{self, Public, PublicParams};
use crate::registry::{NoticeHandler, Registry, RegistrySink, reconnect_spread_ms};
use crate::serve::{ServeState, accept_loop};
use crate::shard::{Input, ShardConfig, ShardCore, Shared, TokioClock, mono_now_cs, run, shard_of};
use crate::supervisor::Supervisor;
use crate::tls::TlsState;
use crate::viewer;

/// One game shard: its input queue, its journal swap buffer and its runner task.
pub struct ShardHandle {
    pub tx: mpsc::Sender<Input>,
    pub shared: Arc<Shared>,
    task: JoinHandle<ShardCore>,
}

/// Longest wait for sockets to finish closing during shutdown.
const CLOSE_DRAIN: Duration = Duration::from_secs(5);

/// The configuration of what [`Server::serve`] puts on the listener besides the sockets.
struct Surfaces {
    allowed_origins: Vec<String>,
    frame_ancestors: String,
    public: PubSection,
    seasons: Vec<SeasonRules>,
}

pub struct Server {
    pub ctx: Arc<ConnCtx>,
    pub shards: Vec<ShardHandle>,
    pub tls: Arc<TlsState>,
    /// Woken when a shard's journal buffer reaches `FLUSH_RECORDS`: the driver's early flush.
    pub flush_wake: Arc<Notify>,
    /// Ended games not archived yet: kept by the driver, read by the season folds.
    pub backlog: Arc<ArchiveBacklog>,
    surfaces: Surfaces,
    /// The public API's state, once [`Server::serve`] has run.
    public: Option<Arc<Public<Reader>>>,
    supervisor: Supervisor,
    local_addr: Option<SocketAddr>,
    stop: watch::Sender<bool>,
    tasks: Vec<JoinHandle<()>>,
}

impl Server {
    /// Spawns the shard runners, the sweepers and the accept loop on the current tokio runtime.
    /// `listener` is the already bound WebSocket listener. Nobody supervises the tasks.
    pub fn start(
        config: &Config,
        auth: Arc<Auth>,
        tls: Arc<TlsState>,
        listener: TcpListener,
        notices: NoticeHandler,
    ) -> std::io::Result<Self> {
        Self::start_with(config, auth, tls, listener, notices, Arc::new(NoLiveGames))
    }

    /// [`Server::start`] with the lobby's [`LiveGames`] lookup, which decides who is admitted
    /// while the server sheds load.
    pub fn start_with(
        config: &Config,
        auth: Arc<Auth>,
        tls: Arc<TlsState>,
        listener: TcpListener,
        notices: NoticeHandler,
        live: Arc<dyn LiveGames>,
    ) -> std::io::Result<Self> {
        let mut server = Self::start_shards(
            config,
            auth,
            tls,
            notices,
            live,
            false,
            &Supervisor::detached(),
        )?;
        server.serve(listener, None)?;
        Ok(server)
    }

    /// Spawns the shard runners and the sweepers; the server accepts nothing until
    /// [`Server::serve`]. The store recovers games into the shards in between. With
    /// `sub_miss_notice` a `sub` for a game a shard does not hold is passed to `notices` as
    /// [`Notice::SubMiss`](crate::shard::Notice::SubMiss) instead of being answered `err gone`.
    pub fn start_shards(
        config: &Config,
        auth: Arc<Auth>,
        tls: Arc<TlsState>,
        notices: NoticeHandler,
        live: Arc<dyn LiveGames>,
        sub_miss_notice: bool,
        supervisor: &Supervisor,
    ) -> std::io::Result<Self> {
        let limits = config.limits.clone();
        let metrics = Arc::new(Metrics::default());
        let registry = Arc::new(Registry::new(
            limits.registry_shards,
            limits.outbound_queue,
            limits.outbound_queue_bytes,
            limits.per_user_sockets,
        ));
        let admission =
            Admission::with_guests(&limits, &config.spectate, config.public.max_http_conns);

        let clock = TokioClock::new();
        // Wall clock at monotonic zero: shard timestamps (`ts`, `recv_ms`) are `base + mono`.
        let wall_base_ms = unix_ms().saturating_sub(mono_now_cs().saturating_mul(10));
        let flush_wake = Arc::new(Notify::new());
        let mut shards = Vec::with_capacity(config.shards.count as usize);
        let mut senders = Vec::with_capacity(config.shards.count as usize);
        for index in 0..config.shards.count {
            let (tx, rx) = mpsc::channel(config.shards.queue);
            let shared = Shared::new();
            shared.journal.set_flush_wake(Arc::clone(&flush_wake));
            let core = ShardCore::new(ShardConfig {
                shard: u16::try_from(index).unwrap_or(u16::MAX),
                max_games: config.shards.max_games,
                max_spectators: config.shards.max_spectators,
                max_guests_per_game: config.spectate.max_guests_per_game,
                wall_base_ms,
                sub_miss_notice,
                ..ShardConfig::default()
            });
            let sink = RegistrySink::new(Arc::clone(&registry), Arc::clone(&notices));
            let guard = supervisor.guard(format!("shard-{index}"));
            let runner = run(core, rx, clock, sink, Arc::clone(&shared));
            let task = tokio::spawn(async move {
                let _guard = guard;
                runner.await
            });
            senders.push(tx.clone());
            shards.push(ShardHandle { tx, shared, task });
        }

        let ctx = Arc::new(ConnCtx {
            limits,
            spectate: config.spectate.clone(),
            auth,
            registry,
            shards: senders.into(),
            metrics,
            admission,
            live,
            lobby: OnceLock::new(),
        });
        let (stop, stopped) = watch::channel(false);
        let tasks = sweepers(&ctx, &stopped, supervisor);
        let backlog = Arc::new(ArchiveBacklog::new(
            shards.iter().map(|s| Arc::clone(&s.shared)).collect(),
        ));
        Ok(Self {
            ctx,
            shards,
            tls,
            flush_wake,
            backlog,
            surfaces: Surfaces {
                allowed_origins: config.auth.allowed_origins.clone(),
                frame_ancestors: config.spectate.frame_ancestors.clone(),
                public: config.public.clone(),
                seasons: config.season_rules(),
            },
            public: None,
            supervisor: supervisor.clone(),
            local_addr: None,
            stop,
            tasks,
        })
    }

    /// Starts the public tasks and the accept loop on `listener` (already bound). Once only.
    /// `store` is the archive the public API and the season folds read (`None` with the
    /// in-memory journal).
    pub fn serve(
        &mut self,
        listener: TcpListener,
        store: Option<Arc<Reader>>,
    ) -> std::io::Result<SocketAddr> {
        let addr = listener.local_addr()?;
        let viewer = viewer::router(&self.surfaces.frame_ancestors)
            .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidInput, e))?;
        let stopped = self.stop.subscribe();
        let (public, tasks) = public::start(
            PublicParams {
                cfg: self.surfaces.public.clone(),
                seasons: self.surfaces.seasons.clone(),
                shards: self.journals(),
                store,
                backlog: Arc::clone(&self.backlog),
            },
            &self.supervisor,
            &stopped,
        );
        self.tasks.extend(tasks);
        let state = Arc::new(ServeState {
            ctx: Arc::clone(&self.ctx),
            tls: Arc::clone(&self.tls),
            allowed_origins: self.surfaces.allowed_origins.clone(),
            public: public::router(Arc::clone(&public))
                .merge(viewer)
                .fallback(public::not_found),
        });
        self.public = Some(public);
        let guard = self.supervisor.guard("accept");
        self.tasks.push(tokio::spawn(async move {
            let _guard = guard;
            accept_loop(listener, state, stopped).await;
        }));
        self.local_addr = Some(addr);
        Ok(addr)
    }

    /// The WebSocket listener's address. Panics before [`Server::serve`].
    pub fn local_addr(&self) -> SocketAddr {
        self.local_addr.expect("Server::serve has not been called")
    }

    /// The public API's state (metrics, season snapshots); `None` before [`Server::serve`].
    pub fn public(&self) -> Option<&Arc<Public<Reader>>> {
        self.public.as_ref()
    }

    /// The shard that owns `game_id`.
    pub fn shard_for(&self, game_id: u64) -> &ShardHandle {
        let count = u32::try_from(self.shards.len()).unwrap_or(u32::MAX);
        &self.shards[shard_of(game_id, count) as usize]
    }

    /// The journal buffers, for the writer.
    pub fn journals(&self) -> Vec<Arc<Shared>> {
        self.shards.iter().map(|s| Arc::clone(&s.shared)).collect()
    }

    /// Orderly stop: refuse new sockets, tell every client to reconnect after a random delay
    /// (spread by socket count), give them the configured grace to leave, close the rest
    /// (1012), wait for the sockets to report `ConnGone`, then stop the shards (each snapshots
    /// its live games into its journal buffer first). Returns the journal buffers: the caller
    /// flushes them to the writer and checkpoints.
    pub async fn shutdown(self) -> Vec<Arc<Shared>> {
        let Self {
            ctx,
            shards,
            stop,
            tasks,
            supervisor,
            ..
        } = self;
        supervisor.begin_shutdown();
        ctx.admission.set_draining(true);
        let _ = stop.send(true);
        let spread = reconnect_spread_ms(ctx.registry.len());
        ctx.registry.broadcast_reconnect(spread);
        for shard in &shards {
            let _ = shard.tx.send(Input::Drain { after_ms: spread }).await;
        }
        let grace = ctx.limits.shutdown_grace();
        let _ = timeout(grace, wait_empty(&ctx.registry)).await;
        ctx.registry.close_all(CloseReason::Draining);
        let _ = timeout(CLOSE_DRAIN, wait_empty(&ctx.registry)).await;

        let mut journals = Vec::with_capacity(shards.len());
        for shard in shards {
            let _ = shard.tx.send(Input::Shutdown).await;
            journals.push(shard.shared);
            drop(shard.tx);
            let _ = shard.task.await;
        }
        for task in tasks {
            let _ = task.await;
        }
        journals
    }
}

async fn wait_empty(registry: &Registry) {
    while !registry.is_empty() {
        sleep(Duration::from_millis(10)).await;
    }
}

/// One sweeper per registry shard (staggered over the interval) and one housekeeping task for
/// the replay set, the deny list and the rate buckets.
fn sweepers(
    ctx: &Arc<ConnCtx>,
    stopped: &watch::Receiver<bool>,
    supervisor: &Supervisor,
) -> Vec<JoinHandle<()>> {
    let period = ctx.limits.sweep_interval();
    let idle_s = u32::try_from(ctx.limits.idle_timeout_ms.div_ceil(1000)).unwrap_or(u32::MAX);
    let shard_count = ctx.registry.shard_count();
    let mut tasks = Vec::with_capacity(shard_count + 1);
    for shard in 0..shard_count {
        let ctx = Arc::clone(ctx);
        let mut stopped = stopped.clone();
        let guard = supervisor.guard(format!("sweeper-{shard}"));
        let offset =
            period * u32::try_from(shard).unwrap_or(0) / u32::try_from(shard_count).unwrap_or(1);
        tasks.push(tokio::spawn(async move {
            let _guard = guard;
            let mut tick = interval_at(tokio::time::Instant::now() + offset + period, period);
            tick.set_missed_tick_behavior(MissedTickBehavior::Skip);
            loop {
                tokio::select! {
                    _ = tick.tick() => {
                        ctx.registry.sweep(shard, idle_s);
                    }
                    _ = stopped.wait_for(|s| *s) => return,
                }
            }
        }));
    }
    let ctx = Arc::clone(ctx);
    let mut stopped = stopped.clone();
    let guard = supervisor.guard("housekeeping");
    tasks.push(tokio::spawn(async move {
        let _guard = guard;
        let mut tick = interval_at(tokio::time::Instant::now() + period, period);
        tick.set_missed_tick_behavior(MissedTickBehavior::Skip);
        loop {
            tokio::select! {
                _ = tick.tick() => {
                    let now = unix_ms();
                    ctx.auth.replay().prune(now);
                    ctx.auth.revocations().prune(now);
                    ctx.admission.prune();
                }
                _ = stopped.wait_for(|s| *s) => return,
            }
        }
    }));
    tasks
}
