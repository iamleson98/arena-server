//! The `arena` binary: loads the configuration, starts the shards and the WebSocket listener
//! and runs until SIGTERM or SIGINT. SIGHUP re-reads the certificate, the key files and the
//! keyring. `arena --check` validates the configuration and key files and exits.
//!
//! The journal consumer is still the in-memory test double (`journal_double`): games are not
//! persisted until the store of slices 4 and 7 replaces it.

use std::path::PathBuf;
use std::process::ExitCode;
use std::sync::Arc;
use std::time::Duration;

use arena_server::admin;
use arena_server::auth::Auth;
use arena_server::config::Config;
use arena_server::conn::unix_ms;
use arena_server::journal_double::CommitDouble;
use arena_server::registry::NoticeHandler;
use arena_server::server::Server;
use arena_server::tls::TlsState;
use tikv_jemallocator::Jemalloc;
use tokio::net::{TcpListener, TcpSocket};
use tokio::signal::unix::{SignalKind, signal};
use tokio::sync::watch;

#[global_allocator]
static ALLOC: Jemalloc = Jemalloc;

type BoxError = Box<dyn std::error::Error + Send + Sync>;

struct Args {
    config: Option<PathBuf>,
    check: bool,
}

fn parse_args() -> Result<Args, BoxError> {
    let mut config = std::env::var_os("ARENA_CONFIG").map(PathBuf::from);
    let mut check = false;
    let mut args = std::env::args_os().skip(1);
    while let Some(arg) = args.next() {
        match arg.to_str() {
            Some("--config") => {
                config = Some(PathBuf::from(args.next().ok_or("--config needs a path")?));
            }
            Some("--check") => check = true,
            _ => {
                return Err(format!(
                    "unknown argument {arg:?}; usage: arena [--config PATH] [--check]"
                )
                .into());
            }
        }
    }
    Ok(Args { config, check })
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

fn load_keys(config: &Config, boot_ms: u64) -> Result<(Auth, TlsState), BoxError> {
    let auth = Auth::from_config(&config.auth, boot_ms)?;
    let tls = TlsState::from_files(
        &config.tls.cert_file,
        &config.tls.key_file,
        config.tls.session_tickets,
    )?;
    Ok((auth, tls))
}

/// SIGHUP: certificate, key and keyring files again. A failure keeps what is running.
fn reload(args: &Args, auth: &Auth, tls: &TlsState) -> Result<(), BoxError> {
    let config = Config::load(args.config.as_deref(), env_pairs())?;
    auth.reload(&config.auth)?;
    tls.reload(
        &config.tls.cert_file,
        &config.tls.key_file,
        config.tls.session_tickets,
    )?;
    Ok(())
}

async fn serve(config: Config, args: Args) -> Result<(), BoxError> {
    let boot_ms = unix_ms();
    let (auth, tls) = load_keys(&config, boot_ms)?;
    if args.check {
        println!("configuration and key files are valid");
        return Ok(());
    }
    let (auth, tls) = (Arc::new(auth), Arc::new(tls));
    let listener = listen(config.listen.ws_addr, config.listen.backlog)?;
    let admin_listener = TcpListener::bind(config.listen.admin_addr).await?;
    let notices: NoticeHandler = Arc::new(|notice| tracing::debug!(?notice, "shard notice"));
    let server = Server::start(
        &config,
        Arc::clone(&auth),
        Arc::clone(&tls),
        listener,
        notices,
    )?;
    tracing::warn!("journal consumer is the in-memory test double: games are not persisted");
    let double = CommitDouble::spawn(server.journals(), Duration::from_millis(5));

    let (admin_stop, mut admin_stopped) = watch::channel(false);
    let admin_app = admin::router(Arc::clone(&server.ctx.admission));
    let admin_task = tokio::spawn(async move {
        axum::serve(admin_listener, admin_app)
            .with_graceful_shutdown(async move {
                let _ = admin_stopped.wait_for(|stopping| *stopping).await;
            })
            .await
    });
    tracing::info!(
        ws = %server.local_addr(),
        admin = %config.listen.admin_addr,
        shards = config.shards.count,
        "listening"
    );

    let mut hup = signal(SignalKind::hangup())?;
    let mut term = signal(SignalKind::terminate())?;
    let mut int = signal(SignalKind::interrupt())?;
    loop {
        tokio::select! {
            _ = hup.recv() => match reload(&args, &auth, &tls) {
                Ok(()) => tracing::info!("reloaded certificate, key and keyring"),
                Err(error) => tracing::warn!(%error, "reload failed, keeping the running configuration"),
            },
            _ = term.recv() => break,
            _ = int.recv() => break,
        }
    }

    tracing::info!("shutting down");
    let journals = server.shutdown().await;
    // The shards have stopped; their last snapshots are in the buffers.
    arena_server::journal_double::commit_all(&journals);
    double.stop().await;
    let _ = admin_stop.send(true);
    let _ = admin_task.await;
    Ok(())
}
