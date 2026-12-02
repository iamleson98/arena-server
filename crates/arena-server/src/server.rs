//! Assembles the in-process server: game shard runners, the socket registry and its sweepers, the
//! WebSocket accept loop, and the orderly shutdown (`docs/ARCHITECTURE.md` §9).
//!
//! # Plug-in points of later slices
//!
//! * **Lobby (slice 7)** creates games with `Server::shard_for(game_id).tx.send(Input::CreateGame
//!   ..)`, putting `Registry::newest_conn(user)` into `PlayerInit::conn`; it learns the outcome
//!   from the [`NoticeHandler`] given to [`Server::start`]. It also implements [`LiveGames`]
//!   (does this user hold a live game?) and passes it to [`Server::start_with`]: while the
//!   server sheds load only sockets of such users are admitted.
//! * **Store (slices 4 and 7)** takes each `ShardHandle::shared.journal` (`take`, write,
//!   `commit(mark)`) in place of [`crate::journal_double`]. At start it announces each shard's
//!   recoveries (`Input::ExpectRecoveries { count }`), sends `Input::Recover` for every live
//!   game it found, and starts no rotation pass until `Shared::recoveries_pending()` is zero
//!   for every shard; a pass answered with `SnapshotProgress::deferred` is repeated later.
//!   Rotation is `Input::Snapshot` as before (`shard::types` module docs).
//! * **Shedding** sets `Admission::set_shedding(true)` when `journal_age` is over its threshold;
//!   new sockets of users without a live game then get 4503 and `/readyz` is 503.
//! * **Deny list (admin route)** calls `ctx.revoke_user(user, until_ms)` and
//!   `ctx.clear_revocation(user)`.
//! * **Metrics** read [`Metrics::visit`] (`ctx.metrics`) and the per-shard `Shared::metrics()`.

use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Duration;

use tokio::net::TcpListener;
use tokio::sync::{mpsc, watch};
use tokio::task::JoinHandle;
use tokio::time::{MissedTickBehavior, interval_at, sleep, timeout};

use crate::admission::Admission;
use crate::auth::Auth;
use crate::close::CloseReason;
use crate::config::Config;
use crate::conn::{ConnCtx, LiveGames, NoLiveGames, unix_ms};
use crate::metrics::Metrics;
use crate::registry::{NoticeHandler, Registry, RegistrySink, reconnect_spread_ms};
use crate::serve::{ServeState, accept_loop};
use crate::shard::{Input, ShardConfig, ShardCore, Shared, TokioClock, mono_now_cs, run, shard_of};
use crate::tls::TlsState;

/// One game shard: its input queue, its journal swap buffer and its runner task.
pub struct ShardHandle {
    pub tx: mpsc::Sender<Input>,
    pub shared: Arc<Shared>,
    task: JoinHandle<ShardCore>,
}

/// Longest wait for sockets to finish closing during shutdown.
const CLOSE_DRAIN: Duration = Duration::from_secs(5);

pub struct Server {
    pub ctx: Arc<ConnCtx>,
    pub shards: Vec<ShardHandle>,
    pub tls: Arc<TlsState>,
    local_addr: SocketAddr,
    stop: watch::Sender<bool>,
    tasks: Vec<JoinHandle<()>>,
}

impl Server {
    /// Spawns the shard runners, the sweepers and the accept loop on the current tokio runtime.
    /// `listener` is the already bound WebSocket listener.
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
        let local_addr = listener.local_addr()?;
        let limits = config.limits.clone();
        let metrics = Arc::new(Metrics::default());
        let registry = Arc::new(Registry::new(
            limits.registry_shards,
            limits.outbound_queue,
            limits.outbound_queue_bytes,
            limits.per_user_sockets,
        ));
        let admission = Admission::new(&limits);

        let clock = TokioClock::new();
        // Wall clock at monotonic zero: shard timestamps (`ts`, `recv_ms`) are `base + mono`.
        let wall_base_ms = unix_ms().saturating_sub(mono_now_cs().saturating_mul(10));
        let mut shards = Vec::with_capacity(config.shards.count as usize);
        let mut senders = Vec::with_capacity(config.shards.count as usize);
        for index in 0..config.shards.count {
            let (tx, rx) = mpsc::channel(config.shards.queue);
            let shared = Shared::new();
            let core = ShardCore::new(ShardConfig {
                shard: u16::try_from(index).unwrap_or(u16::MAX),
                max_games: config.shards.max_games,
                max_spectators: config.shards.max_spectators,
                wall_base_ms,
                ..ShardConfig::default()
            });
            let sink = RegistrySink::new(Arc::clone(&registry), Arc::clone(&notices));
            let task = tokio::spawn(run(core, rx, clock, sink, Arc::clone(&shared)));
            senders.push(tx.clone());
            shards.push(ShardHandle { tx, shared, task });
        }

        let ctx = Arc::new(ConnCtx {
            limits,
            auth,
            registry,
            shards: senders.into(),
            metrics,
            admission,
            live,
        });
        let (stop, stopped) = watch::channel(false);
        let mut tasks = sweepers(&ctx, &stopped);
        let state = Arc::new(ServeState {
            ctx: Arc::clone(&ctx),
            tls: Arc::clone(&tls),
            allowed_origins: config.auth.allowed_origins.clone(),
        });
        tasks.push(tokio::spawn(accept_loop(listener, state, stopped)));
        Ok(Self {
            ctx,
            shards,
            tls,
            local_addr,
            stop,
            tasks,
        })
    }

    pub fn local_addr(&self) -> SocketAddr {
        self.local_addr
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
            ..
        } = self;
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
fn sweepers(ctx: &Arc<ConnCtx>, stopped: &watch::Receiver<bool>) -> Vec<JoinHandle<()>> {
    let period = ctx.limits.sweep_interval();
    let idle_s = u32::try_from(ctx.limits.idle_timeout_ms.div_ceil(1000)).unwrap_or(u32::MAX);
    let shard_count = ctx.registry.shard_count();
    let mut tasks = Vec::with_capacity(shard_count + 1);
    for shard in 0..shard_count {
        let ctx = Arc::clone(ctx);
        let mut stopped = stopped.clone();
        let offset =
            period * u32::try_from(shard).unwrap_or(0) / u32::try_from(shard_count).unwrap_or(1);
        tasks.push(tokio::spawn(async move {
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
    tasks.push(tokio::spawn(async move {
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
