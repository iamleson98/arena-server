//! The `arena` binary: loads the configuration, opens the store, recovers every live game,
//! starts the shards and the WebSocket listener and runs until SIGTERM or SIGINT. SIGHUP
//! re-reads the certificate, the key files and the keyring, all or nothing, then applies the
//! seasons' exclusions and void windows (D-62). `arena --check` validates the configuration and
//! key files and exits.
//!
//! Games are persisted in SQLite (`store.path`). The in-memory journal double exists for
//! development only: it is used **only** with `--dev-memory-journal` (or
//! `dev.memory_journal = true`), logs an error saying that nothing is persisted, and is never a
//! fallback. A core task that dies makes the process exit non-zero (`arena_server::supervisor`).

use std::path::PathBuf;
use std::process::ExitCode;
use std::sync::Arc;
use std::time::Duration;

use arena_server::admin;
use arena_server::auth::Auth;
use arena_server::config::Config;
use arena_server::conn::unix_ms;
use arena_server::fdlimit::{self, FdCheck};
use arena_server::lobby::LobbyStats;
use arena_server::registry::NoticeHandler;
use arena_server::reload::{apply_lobby, reload_keys};
use arena_server::rest::ApiKey;
use arena_server::season_task::Seasons;
use arena_server::startup::{JournalMode, StartParams, recover_and_start, start_memory};
use arena_server::tls::TlsState;
use tikv_jemallocator::Jemalloc;
use tokio::net::{TcpListener, TcpSocket};
use tokio::signal::unix::{SignalKind, signal};
use tokio::sync::watch;

#[global_allocator]
static ALLOC: Jemalloc = Jemalloc;

type BoxError = Box<dyn std::error::Error + Send + Sync>;

const USAGE: &str = "usage: arena [--config PATH] [--check] [--dev-memory-journal]";

struct Args {
    config: Option<PathBuf>,
    check: bool,
    dev_memory_journal: bool,
}

fn parse_args() -> Result<Args, BoxError> {
    let mut config = std::env::var_os("ARENA_CONFIG").map(PathBuf::from);
    let mut check = false;
    let mut dev_memory_journal = false;
    let mut args = std::env::args_os().skip(1);
    while let Some(arg) = args.next() {
        match arg.to_str() {
            Some("--config") => {
                config = Some(PathBuf::from(args.next().ok_or("--config needs a path")?));
            }
            Some("--check") => check = true,
            Some("--dev-memory-journal") => dev_memory_journal = true,
            _ => return Err(format!("unknown argument {arg:?}; {USAGE}").into()),
        }
    }
    Ok(Args {
        config,
        check,
        dev_memory_journal,
    })
}

/// The process environment as UTF-8 pairs (a variable that is not UTF-8 is skipped, never a
/// panic).
fn env_pairs() -> impl Iterator<Item = (String, String)> {
    std::env::vars_os().filter_map(|(k, v)| Some((k.into_string().ok()?, v.into_string().ok()?)))
}

/// A listener with the configured backlog and `SO_REUSEADDR` (quick restarts).
fn listen(addr: std::net::SocketAddr, backlog: u32) -> std::io::Result<TcpListener> {
    let socket = if addr.is_ipv4() {
        TcpSocket::new_v4()?
    } else {
        TcpSocket::new_v6()?
    };
    socket.set_reuseaddr(true)?;
    socket.bind(addr)?;
    socket.listen(backlog)
}

fn init_logging(level: &str) {
    let level = level
        .parse::<tracing::Level>()
        .unwrap_or(tracing::Level::INFO);
    tracing_subscriber::fmt()
        .json()
        .with_max_level(level)
        .with_target(false)
        .init();
}

fn main() -> ExitCode {
    match run() {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("arena: {error}");
            ExitCode::FAILURE
        }
    }
}

fn run() -> Result<(), BoxError> {
    let args = parse_args()?;
    let config = Config::load(args.config.as_deref(), env_pairs())?;
    init_logging(&config.log.level);
    let workers = std::thread::available_parallelism().map_or(1, std::num::NonZero::get);
    tokio::runtime::Builder::new_multi_thread()
        .worker_threads(workers)
        .enable_all()
        .build()?
        .block_on(serve(config, args))
}

type Keys = (Auth, TlsState, Option<ApiKey>);

/// Every secret and certificate the process reads at start (`arena --check` validates them).
/// The API key is read once: rotating it takes a restart.
fn load_keys(config: &Config, boot_ms: u64) -> Result<Keys, BoxError> {
    let auth = Auth::from_config(&config.auth, boot_ms)?;
    let tls = TlsState::from_files(
        &config.tls.cert_file,
        &config.tls.key_file,
        config.tls.session_tickets,
    )?;
    let api = ApiKey::from_config(&config.api)?;
    Ok((auth, tls, api))
}

/// SIGHUP: certificate, key, keyring and resume key files again, then
/// `lobby.same_network_rated`, then the seasons' `exclude` and `void` (each season on its own,
/// `Seasons::reload` logs what it applied or refused). The configuration and the key files are
/// validated first and swapped together; a failure of any one keeps all that is running.
fn reload(
    args: &Args,
    auth: &Auth,
    tls: &TlsState,
    lobby: &LobbyStats,
    seasons: Option<&Seasons>,
) -> Result<(), BoxError> {
    let config = Config::load(args.config.as_deref(), env_pairs())?;
    reload_keys(&config, auth, tls)?;
    if apply_lobby(&config, lobby) {
        tracing::info!(
            same_network_rated = config.lobby.same_network_rated,
            "lobby.same_network_rated changed"
        );
    }
    if let Some(seasons) = seasons {
        seasons.reload(config.season_reload());
    }
    Ok(())
}

async fn serve(config: Config, args: Args) -> Result<(), BoxError> {
    let boot_ms = unix_ms();
    let (auth, tls, api_key) = load_keys(&config, boot_ms)?;
    let mode = JournalMode::select(&config, args.dev_memory_journal);
    if mode == JournalMode::Store {
        config.validate_store_path()?;
    }
    if args.check {
        println!("configuration and key files are valid");
        return Ok(());
    }
    if mode == JournalMode::Memory {
        tracing::error!(
            "DEVELOPMENT MODE: the journal is an in-memory test double. Nothing is persisted and \
             a restart loses every game. Do not run this in production"
        );
    }
    match fdlimit::check(config.limits.max_sockets, fdlimit::soft_nofile()) {
        FdCheck::Enough => {}
        FdCheck::Unknown => {
            tracing::info!("the open-file limit cannot be read on this platform; not checked");
        }
        FdCheck::TooLow { limit, required } => {
            return Err(format!(
                "the open-file limit is {limit} but limits.max_sockets = {max} needs {required} \
                 (two per socket plus {margin}): raise LimitNOFILE (systemd) or `ulimit -n`, or \
                 lower limits.max_sockets",
                max = config.limits.max_sockets,
                margin = fdlimit::MARGIN,
            )
            .into());
        }
    }
    let (auth, tls) = (Arc::new(auth), Arc::new(tls));
    let listener = listen(config.listen.ws_addr, config.listen.backlog)?;
    let admin_listener = TcpListener::bind(config.listen.admin_addr).await?;
    let notices: NoticeHandler = Arc::new(|notice| tracing::debug!(?notice, "shard notice"));
    let params = StartParams {
        auth: Arc::clone(&auth),
        tls: Arc::clone(&tls),
        listener,
        notices,
    };
    let mut running = match mode {
        JournalMode::Store => recover_and_start(&config, params).await?,
        JournalMode::Memory => start_memory(&config, params)?,
    };

    // The admin listener answers once recovery is complete: until then a probe gets no
    // answer, which is "not ready".
    let (admin_stop, mut admin_stopped) = watch::channel(false);
    if api_key.is_none() {
        tracing::info!("api.key_file is not set: /api/v1 is not served");
    }
    let admin_app = admin::app(&running, &config, api_key);
    let admin_task = tokio::spawn(async move {
        axum::serve(admin_listener, admin_app)
            .with_graceful_shutdown(async move {
                let _ = admin_stopped.wait_for(|stopping| *stopping).await;
            })
            .await
    });
    tracing::info!(
        ws = %running.server.local_addr(),
        admin = %config.listen.admin_addr,
        shards = config.shards.count,
        store = %config.store.path.display(),
        "listening"
    );

    arena_server::notify::ready();
    let mut hup = signal(SignalKind::hangup())?;
    let mut term = signal(SignalKind::terminate())?;
    let mut int = signal(SignalKind::interrupt())?;
    loop {
        tokio::select! {
            _ = hup.recv() => match reload(
                &args,
                &auth,
                &tls,
                &running.lobby_stats,
                running.server.public().map(|p| p.seasons().as_ref()),
            ) {
                Ok(()) => tracing::info!("reloaded certificate, key, keyring, resume keys, lobby.same_network_rated and season amendments"),
                Err(error) => tracing::warn!(%error, "reload failed, nothing was changed"),
            },
            _ = term.recv() => break,
            _ = int.recv() => break,
            exit = running.core_failure() => {
                tracing::error!(
                    task = %exit.task,
                    panicked = exit.panicked,
                    "a core task ended: the server is not ready, flushing and exiting so that \
                     systemd restarts it and recovery runs"
                );
                running.emergency_stop(EMERGENCY_FLUSH).await;
                return Err(format!("core task {} ended", exit.task).into());
            }
        }
    }

    arena_server::notify::stopping();
    tracing::info!("shutting down");
    let report = running.shutdown().await;
    let _ = admin_stop.send(true);
    let _ = admin_task.await;
    if report.lost_records > 0 || report.error.is_some() {
        tracing::error!(?report, "shutdown could not flush everything");
        return Err("shutdown flush failed".into());
    }
    tracing::info!(checkpointed = report.checkpointed, "stopped");
    Ok(())
}

/// Longest the failure path waits for its best-effort journal flush.
const EMERGENCY_FLUSH: Duration = Duration::from_secs(5);
