//! `arena-bot`: load generator and verifier for the arena server. See `docs/RUNBOOK.md`
//! "Load test" for the commands and the pass criteria.

use std::net::SocketAddr;
use std::path::PathBuf;
use std::process::ExitCode;
use std::time::Duration;

use arena_bot::ctx::{PlayCfg, parse_tcs};
use arena_bot::harness::{GenSpec, Server, generate, proc};
use arena_bot::report::RunReport;
use arena_bot::rest::Api;
use arena_bot::scenario::{RunCfg, Scenario, read_ledger, run, verify_ledger};
use arena_bot::verify::Opts;
use clap::{Args, Parser, Subcommand, ValueEnum};

#[derive(Parser)]
#[command(
    name = "arena-bot",
    about = "Load test and verification bot for the arena server"
)]
struct Cli {
    #[command(subcommand)]
    command: Cmd,
}

#[derive(Subcommand)]
enum Cmd {
    /// Write a server configuration (certificate, ticket keyring, keys, data directory).
    GenConfig(GenArgs),
    /// Run a scenario against a freshly started `arena` process, then verify.
    Run(Box<RunArgs>),
    /// Check a ledger file against a running server's REST API.
    Verify(VerifyArgs),
    /// Print the text summary of JSON reports.
    Report(ReportArgs),
}

#[derive(Args)]
struct GenArgs {
    #[arg(long)]
    out: PathBuf,
    #[arg(long, default_value_t = 12_000)]
    max_sockets: usize,
    #[arg(long, default_value_t = 32)]
    shards: u32,
    #[arg(long, default_value_t = 20_000)]
    rotation_period_ms: u64,
    #[arg(long, default_value = "info")]
    log_level: String,
}

#[derive(Clone, Copy, ValueEnum)]
enum ScenarioArg {
    Idle,
    Games,
    Crash,
    Slow,
    Storm,
}

#[derive(Args)]
struct RunArgs {
    #[arg(value_enum)]
    scenario: ScenarioArg,
    /// The `arena` binary to run.
    #[arg(
        long,
        env = "ARENA_BOT_SERVER_BIN",
        default_value = "target/release/arena"
    )]
    server_bin: PathBuf,
    /// Where the generated configuration, the data directory and the server log go (default: a
    /// temporary directory that is removed afterwards).
    #[arg(long, env = "ARENA_BOT_WORK_DIR")]
    work_dir: Option<PathBuf>,
    #[arg(long, env = "ARENA_BOT_REPORT")]
    report: Option<PathBuf>,
    /// Write every game's ledger as JSON lines (for `verify` and for forensics).
    #[arg(long, env = "ARENA_BOT_LEDGER")]
    ledger: Option<PathBuf>,
    #[arg(long, env = "ARENA_BOT_SEED", default_value_t = 1)]
    seed: u64,
    /// Concurrent games (two sockets each).
    #[arg(long, env = "ARENA_BOT_GAMES", default_value_t = 100)]
    games: usize,
    /// Seconds of play after the ramp (idle: seconds the sockets are held).
    #[arg(long, env = "ARENA_BOT_DURATION_S", default_value_t = 60)]
    duration_s: u64,
    #[arg(long, env = "ARENA_BOT_DRAIN_S", default_value_t = 180)]
    drain_s: u64,
    #[arg(long, env = "ARENA_BOT_RAMP_PER_S", default_value_t = 200)]
    ramp_per_s: usize,
    /// idle: sockets; storm: idle sockets on top of the players.
    #[arg(long, env = "ARENA_BOT_SOCKETS", default_value_t = 0)]
    sockets: usize,
    #[arg(long, env = "ARENA_BOT_SPECTATORS", default_value_t = 0)]
    spectators: usize,
    /// slow: spectators that stop reading (default: 5 % of the players).
    #[arg(long, env = "ARENA_BOT_SLOW_SPECTATORS")]
    slow_spectators: Option<usize>,
    /// Time controls INIT+INC with weights, for example `60+0:3,180+2:5,600+5:2`.
    #[arg(
        long,
        env = "ARENA_BOT_TC_MIX",
        default_value = "60+0:3,180+2:5,600+5:2"
    )]
    tc_mix: String,
    #[arg(long, default_value_t = 0.7)]
    rated_fraction: f64,
    /// Median think time and the shape of the log-normal around it.
    #[arg(long, env = "ARENA_BOT_THINK_MS", default_value_t = 1500.0)]
    think_median_ms: f64,
    #[arg(long, default_value_t = 0.7)]
    think_sigma: f64,
    /// Weights of how games are planned to end: resign, draw, abort, fool's mate, play on.
    #[arg(long, default_value = "0.35,0.10,0.05,0.05,0.45")]
    plan_weights: String,
    /// A planned resign or draw offer comes at a ply in this range.
    #[arg(long, default_value = "6-70")]
    plies: String,
    #[arg(long, default_value_t = 120)]
    max_plies: u32,
    /// Per move, the chance that the player drops its socket and reconnects.
    #[arg(long, default_value_t = 0.0)]
    reconnect_prob: f64,
    /// Share of players that stop reading once their game is under way (slow: default 0.05).
    #[arg(long)]
    slow_fraction: Option<f64>,
    #[arg(long, default_value_t = 50)]
    stall_s: u64,
    /// slow: also fail when stalled sockets that keep sending are never closed.
    #[arg(long)]
    require_noisy_close: bool,
    /// crash: the kill comes at a random time in this range of seconds after the ramp.
    #[arg(long, default_value = "30-60")]
    crash_after_s: String,
    /// crash: stop the server with SIGTERM (a graceful deploy) instead of SIGKILL.
    #[arg(long)]
    graceful: bool,
    #[arg(long, default_value_t = 60)]
    post_crash_s: u64,
    #[arg(long, default_value_t = 20)]
    storm_after_s: u64,
    #[arg(long, default_value_t = 10)]
    storm_window_s: u64,
    #[arg(long, default_value_t = 120)]
    storm_deadline_s: u64,
    /// Fail when the move round trip p99 is above this (0: report only).
    #[arg(long, default_value_t = 0.0)]
    max_move_p99_ms: f64,
    #[arg(long, default_value_t = 25)]
    loss_window_ms: u64,
    #[arg(long, default_value_t = 200)]
    rating_sample: usize,
    #[arg(long, default_value_t = 32)]
    shards: u32,
    #[arg(long, default_value_t = 20_000)]
    rotation_period_ms: u64,
    #[arg(long, default_value = "info")]
    server_log_level: String,
}

#[derive(Args)]
struct VerifyArgs {
    #[arg(long)]
    ledger: PathBuf,
    /// Admin listener of the server (`listen.admin_addr`).
    #[arg(long)]
    admin: SocketAddr,
    #[arg(long)]
    api_key_file: PathBuf,
    #[arg(long)]
    report: Option<PathBuf>,
    #[arg(long, default_value_t = 25)]
    loss_window_ms: u64,
    #[arg(long, default_value_t = 200)]
    rating_sample: usize,
}

#[derive(Args)]
struct ReportArgs {
    files: Vec<PathBuf>,
}

fn range(text: &str, what: &str) -> Result<(u64, u64), String> {
    let (lo, hi) = text.split_once('-').unwrap_or((text, text));
    match (lo.trim().parse::<u64>(), hi.trim().parse::<u64>()) {
        (Ok(lo), Ok(hi)) if lo <= hi => Ok((lo, hi)),
        _ => Err(format!("--{what} {text:?} is not LO-HI")),
    }
}

fn build_cfg(a: &RunArgs, command: String) -> Result<RunCfg, String> {
    let scenario = match a.scenario {
        ScenarioArg::Idle => Scenario::Idle,
        ScenarioArg::Games => Scenario::Games,
        ScenarioArg::Crash => Scenario::Crash,
        ScenarioArg::Slow => Scenario::Slow,
        ScenarioArg::Storm => Scenario::Storm,
    };
    let weights: Vec<f64> = a
        .plan_weights
        .split(',')
        .map(|w| {
            w.trim()
                .parse::<f64>()
                .map_err(|_| format!("bad plan weight {w:?}"))
        })
        .collect::<Result<_, _>>()?;
    let plan_weights: [f64; 5] = weights
        .try_into()
        .map_err(|_| "--plan-weights needs five numbers".to_owned())?;
    let (plo, phi) = range(&a.plies, "plies")?;
    let (clo, chi) = range(&a.crash_after_s, "crash-after-s")?;
    let slow = scenario == Scenario::Slow;
    let play = PlayCfg {
        seed: a.seed,
        tcs: parse_tcs(&a.tc_mix)?,
        rated_fraction: a.rated_fraction,
        think_median_ms: a.think_median_ms,
        think_sigma: a.think_sigma,
        plan_weights,
        plies: (plo as u32, phi as u32),
        max_plies: a.max_plies,
        reconnect_prob: a.reconnect_prob,
        slow_fraction: a.slow_fraction.unwrap_or(if slow { 0.05 } else { 0.0 }),
        stall_ms: a.stall_s * 1_000,
        ..PlayCfg::default()
    };
    Ok(RunCfg {
        scenario,
        play,
        games: a.games,
        ramp_per_s: a.ramp_per_s.max(1),
        duration: Duration::from_secs(a.duration_s),
        drain: Duration::from_secs(a.drain_s),
        idle_sockets: a.sockets,
        spectators: a.spectators,
        slow_spectators: a.slow_spectators.unwrap_or(a.games * 2 / 20),
        crash_after: (Duration::from_secs(clo), Duration::from_secs(chi)),
        graceful_restart: a.graceful,
        post_crash: Duration::from_secs(a.post_crash_s),
        storm_after: Duration::from_secs(a.storm_after_s),
        storm_window: Duration::from_secs(a.storm_window_s),
        storm_deadline: Duration::from_secs(a.storm_deadline_s),
        require_noisy_close: a.require_noisy_close,
        max_move_p99_ms: a.max_move_p99_ms,
        verify: Opts {
            loss_window_ms: a.loss_window_ms,
            rating_sample: a.rating_sample,
            ..Opts::default()
        },
        ledger_path: a.ledger.clone(),
        sample_every: Duration::from_secs(2),
        command,
    })
}

async fn cmd_run(args: RunArgs) -> Result<bool, String> {
    let command = std::env::args().skip(1).collect::<Vec<_>>().join(" ");
    let cfg = build_cfg(&args, command)?;
    let sockets = cfg.games * 2 + cfg.idle_sockets + cfg.spectators + cfg.slow_spectators;
    let max_sockets = sockets + sockets / 5 + 200;
    if let Some(soft) = proc::nofile_soft()
        && soft < (2 * max_sockets + 600) as u64
    {
        return Err(format!(
            "the open-file limit is {soft}; this run needs about {} (run `ulimit -n {}` first)",
            2 * max_sockets + 600,
            (2 * max_sockets + 600).next_power_of_two()
        ));
    }
    let temp;
    let dir = match &args.work_dir {
        Some(dir) => dir.clone(),
        None => {
            temp = tempfile::tempdir().map_err(|e| e.to_string())?;
            temp.path().to_owned()
        }
    };
    std::fs::create_dir_all(&dir).map_err(|e| format!("{}: {e}", dir.display()))?;
    let mut spec = GenSpec::new(&dir, max_sockets);
    spec.shards = args.shards;
    spec.rotation_period_ms = args.rotation_period_ms;
    spec.log_level = args.server_log_level.clone();
    let generated = generate(&spec)?;
    let target = generated.target(false)?;
    let mut server = Server::new(&args.server_bin, &generated, &dir.join("server.log"));
    let ready = server.start(Duration::from_secs(120)).await?;
    eprintln!(
        "server ready after {} ms (pid {:?}), work dir {}",
        ready.as_millis(),
        server.pid(),
        dir.display()
    );
    let report = run(cfg, target, Some(server)).await?;
    print!("{}", report.text());
    if let Some(path) = &args.report {
        let json = serde_json::to_string_pretty(&report).map_err(|e| e.to_string())?;
        std::fs::write(path, json).map_err(|e| format!("{}: {e}", path.display()))?;
    }
    Ok(report.ok)
}

async fn cmd_verify(args: VerifyArgs) -> Result<bool, String> {
    let text = std::fs::read_to_string(&args.ledger)
        .map_err(|e| format!("{}: {e}", args.ledger.display()))?;
    let (recs, kills) = read_ledger(&text)?;
    let key = std::fs::read_to_string(&args.api_key_file)
        .map_err(|e| format!("{}: {e}", args.api_key_file.display()))?;
    let api = Api::new(args.admin, key.trim());
    let opts = Opts {
        loss_window_ms: args.loss_window_ms,
        rating_sample: args.rating_sample,
        ..Opts::default()
    };
    let report = verify_ledger(&api, recs, kills, opts).await?;
    println!(
        "verify: {} games, {} violations {:?}",
        report.games_checked, report.violation_total, report.by_kind
    );
    for violation in report.violations.iter().take(30) {
        println!("  {violation}");
    }
    if let Some(path) = &args.report {
        let json = serde_json::to_string_pretty(&report).map_err(|e| e.to_string())?;
        std::fs::write(path, json).map_err(|e| format!("{}: {e}", path.display()))?;
    }
    Ok(report.ok)
}

fn cmd_report(args: &ReportArgs) -> Result<bool, String> {
    let mut ok = true;
    for path in &args.files {
        let text = std::fs::read_to_string(path).map_err(|e| format!("{}: {e}", path.display()))?;
        let report: RunReport =
            serde_json::from_str(&text).map_err(|e| format!("{}: {e}", path.display()))?;
        println!("== {}", path.display());
        print!("{}", report.text());
        ok &= report.ok;
    }
    Ok(ok)
}

fn main() -> ExitCode {
    let cli = Cli::parse();
    let runtime = match tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
    {
        Ok(runtime) => runtime,
        Err(error) => {
            eprintln!("arena-bot: {error}");
            return ExitCode::from(2);
        }
    };
    let result = runtime.block_on(async {
        match cli.command {
            Cmd::GenConfig(a) => {
                let mut spec = GenSpec::new(&a.out, a.max_sockets);
                spec.shards = a.shards;
                spec.rotation_period_ms = a.rotation_period_ms;
                spec.log_level = a.log_level;
                let generated = generate(&spec)?;
                println!(
                    "{}",
                    serde_json::to_string_pretty(&generated.info(&a.out))
                        .map_err(|e| e.to_string())?
                );
                Ok(true)
            }
            Cmd::Run(a) => cmd_run(*a).await,
            Cmd::Verify(a) => cmd_verify(a).await,
            Cmd::Report(a) => cmd_report(&a),
        }
    });
    match result {
        Ok(true) => ExitCode::SUCCESS,
        Ok(false) => ExitCode::from(1),
        Err(error) => {
            eprintln!("arena-bot: {error}");
            ExitCode::from(2)
        }
    }
}
