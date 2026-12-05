//! `arena-bot`: load generator and verifier for the arena server. See `docs/RUNBOOK.md`
//! "Load test" for the commands and the pass criteria.

use std::net::SocketAddr;
use std::path::PathBuf;
use std::process::ExitCode;
use std::time::Duration;

use arena_bot::attach::{
    AttachArgs, AttachSpec, Trust, auto_user_offset, preflight, resolve_admin,
};
use arena_bot::ctx::{PlayCfg, parse_tcs};
use arena_bot::harness::{GenSpec, Server, generate, proc};
use arena_bot::ledger::{Kill, assign_epochs};
use arena_bot::report::RunReport;
use arena_bot::rest::Api;
use arena_bot::scenario::{
    AudienceCfg, RunCfg, Scenario, read_close_log, read_feed_baseline, read_ledger, run,
    verify_ledger,
};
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
    /// Run a scenario against a freshly started `arena` process (or, with `--attach`, against a
    /// server that is already running), then verify.
    Run(Box<RunArgs>),
    /// Check a ledger file against a running server's REST API.
    Verify(VerifyArgs),
    /// Print the text summary of JSON reports.
    Report(ReportArgs),
    /// Compare the players' move round trip p99 of a run with a baseline run (exit 1 when it
    /// is more than `--max-ratio` times the baseline's and more than `--slack-ms` above it).
    Compare(CompareArgs),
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
    /// Extra DNS names or IP addresses for the test certificate (repeatable), for attaching to a
    /// remote server with `--ca-cert` instead of skipping verification.
    #[arg(long = "san")]
    san: Vec<String>,
    #[command(flatten)]
    guests: GuestLimits,
}

/// `[spectate]` and `[pub]` values of a generated config (default: the server's, and guest
/// sockets a share of `max_sockets`).
#[derive(Args)]
struct GuestLimits {
    #[arg(long)]
    max_guest_sockets: Option<usize>,
    #[arg(long)]
    guest_per_ip: Option<usize>,
    #[arg(long)]
    max_guests_per_game: Option<usize>,
    /// `pub.rate_per_s`: public requests per second per network.
    #[arg(long)]
    pub_rate_per_s: Option<u32>,
    #[arg(long)]
    pub_rate_burst: Option<u32>,
}

impl GuestLimits {
    fn apply(&self, spec: &mut GenSpec) {
        spec.max_guest_sockets = self.max_guest_sockets.or(spec.max_guest_sockets);
        spec.guest_per_ip = self.guest_per_ip.or(spec.guest_per_ip);
        spec.max_guests_per_game = self.max_guests_per_game.or(spec.max_guests_per_game);
        spec.pub_rate_per_s = self.pub_rate_per_s.or(spec.pub_rate_per_s);
        spec.pub_rate_burst = self.pub_rate_burst.or(spec.pub_rate_burst);
    }
}

#[derive(Clone, Copy, PartialEq, Eq, ValueEnum)]
enum ScenarioArg {
    Idle,
    Games,
    Crash,
    Slow,
    Storm,
    /// S8: players, guests on one hot game and over the others, a cap probe and a `/pub` probe.
    Audience,
}

#[derive(Args)]
struct RunArgs {
    #[arg(value_enum)]
    scenario: ScenarioArg,
    /// The `arena` binary to run (default `target/release/arena`; not with `--attach`).
    #[arg(long, env = "ARENA_BOT_SERVER_BIN")]
    server_bin: Option<PathBuf>,
    /// Where the generated configuration, the data directory and the server log go (default: a
    /// temporary directory that is removed afterwards; not with `--attach`).
    #[arg(long, env = "ARENA_BOT_WORK_DIR")]
    work_dir: Option<PathBuf>,
    /// Attach mode: drive a server that is already running, `https://HOST[:PORT]` of its
    /// WebSocket listener. The bot never starts, stops or kills it; `crash` is local only.
    #[arg(long, env = "ARENA_BOT_ATTACH")]
    attach: Option<String>,
    /// Attach: REST and `/metrics` base, `http://HOST:PORT` (the admin listener is plain HTTP
    /// on loopback: an `ssh -L` tunnel such as `http://127.0.0.1:19090`).
    #[arg(long, env = "ARENA_BOT_ADMIN_URL")]
    admin_url: Option<String>,
    /// Attach: the server's `api.key_file` content.
    #[arg(long, env = "ARENA_BOT_API_KEY_FILE")]
    api_key_file: Option<PathBuf>,
    /// Attach: the ticket signing secret (hex; `gen-config` writes `ticket-signing.key`).
    #[arg(long, env = "ARENA_BOT_TICKET_KEY_FILE")]
    ticket_key_file: Option<PathBuf>,
    /// Attach: the `kid` under which the server's `[[auth.keys]]` lists that key's public half.
    #[arg(long, env = "ARENA_BOT_KID")]
    kid: Option<String>,
    /// Attach: PEM file of the certificates to trust: the server's own, or a CA bundle such as
    /// /etc/ssl/certs/ca-certificates.crt for a publicly issued one.
    #[arg(long, env = "ARENA_BOT_CA_CERT")]
    ca_cert: Option<PathBuf>,
    /// Attach: do not check the server's certificate. A self-signed TEST node only; anyone on
    /// the path can read and change the traffic.
    #[arg(long)]
    insecure_skip_verify: bool,
    /// Attach: a shell command (for example `ssh vps ...`) that prints the server process's
    /// `VmRSS:` line, its `/proc/PID/stat` line and `wal_bytes N`; run every 5 s. Anything it
    /// does not print comes from `/metrics`.
    #[arg(long, env = "ARENA_BOT_SERVER_STATS_CMD")]
    server_stats_cmd: Option<String>,
    /// Added to every bot user id (attach: default a fresh offset per run, so a server that was
    /// played on before has no rating rows for these users; local: 0).
    #[arg(long, env = "ARENA_BOT_USER_OFFSET")]
    user_offset: Option<u64>,
    /// Play and write `--ledger`, check nothing: `arena-bot verify --ledger F --kill-at-ms T`
    /// does it afterwards (a server stopped from outside during the run).
    #[arg(long, requires = "ledger")]
    defer_verify: bool,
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
    /// Share of rated games (default 0.7; audience: 1, guests watch rated games only).
    #[arg(long)]
    rated_fraction: Option<f64>,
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
    /// audience: guests on the hot game, all joining within `--storm-window-s`.
    #[arg(long, default_value_t = 1_000)]
    hot_guests: usize,
    /// audience: guests spread over the other live rated games.
    #[arg(long, default_value_t = 2_000)]
    spread_guests: usize,
    /// audience: the server's `spectate.max_guest_sockets` (local run: written into the config,
    /// default hot + spread + 200; attached: default the server default 3000).
    #[arg(long)]
    guest_cap: Option<usize>,
    /// audience: guest sockets the cap probe opens beyond the cap; all of them must be refused.
    #[arg(long, default_value_t = 100)]
    cap_extra: usize,
    /// audience: `/pub` requests per second and for how many seconds.
    #[arg(long, default_value_t = 200)]
    pub_rate: u32,
    #[arg(long, default_value_t = 20)]
    pub_probe_s: u64,
    /// audience: the server's `pub.rate_per_s` (local run: written into the config, default
    /// twice `--pub-rate` so the probe is served; attached: default the server default 100).
    #[arg(long)]
    pub_net_rate: Option<u32>,
    /// audience: the server's `pub.lb_refresh_s`.
    #[arg(long, default_value_t = 60)]
    lb_refresh_s: u64,
    /// audience (local run): `spectate.guest_per_ip` and `max_guests_per_game` (defaults: room
    /// for every guest of the run on one address and on the hot game).
    #[arg(long)]
    guest_per_ip: Option<usize>,
    #[arg(long)]
    max_guests_per_game: Option<usize>,
    #[arg(long, default_value_t = 250.0)]
    max_hot_fanout_p99_ms: f64,
    #[arg(long, default_value_t = 500.0)]
    max_fanout_p99_ms: f64,
    #[arg(long, default_value_t = 2_000.0)]
    max_storm_p99_ms: f64,
}

#[derive(Args)]
struct CompareArgs {
    /// The reference run (a `games` report).
    #[arg(long)]
    base: PathBuf,
    /// The run to check (an `audience` report).
    #[arg(long)]
    run: PathBuf,
    #[arg(long, default_value_t = 1.5)]
    max_ratio: f64,
    /// An increase up to this many milliseconds always passes: on loopback both p99s are
    /// fractions of a millisecond, where a ratio measures scheduling noise, not the server.
    #[arg(long, default_value_t = 5.0)]
    slack_ms: f64,
}

#[derive(Args)]
struct VerifyArgs {
    #[arg(long)]
    ledger: PathBuf,
    /// Admin listener of the server (`listen.admin_addr`).
    #[arg(
        long,
        required_unless_present = "admin_url",
        conflicts_with = "admin_url"
    )]
    admin: Option<SocketAddr>,
    /// The admin listener as `http://HOST:PORT` (an `ssh -L` tunnel).
    #[arg(long)]
    admin_url: Option<String>,
    #[arg(long)]
    api_key_file: PathBuf,
    /// A server stop the ledger does not know (SIGKILL from outside): Unix ms when it was sent,
    /// from the bot host's clock; `MS:graceful` for a SIGTERM stop. Repeatable.
    #[arg(long = "kill-at-ms")]
    kill_at_ms: Vec<String>,
    /// The last feed `seq` before the run (default: what the ledger recorded).
    #[arg(long)]
    feed_baseline: Option<u64>,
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
        ScenarioArg::Audience => Scenario::Audience,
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
        rated_fraction: a
            .rated_fraction
            .unwrap_or(if scenario == Scenario::Audience {
                1.0
            } else {
                0.7
            }),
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
        user_offset: a.user_offset.unwrap_or(0),
        server_stats_cmd: a.server_stats_cmd.clone(),
        defer_verify: a.defer_verify,
        attach: None,
        audience: (scenario == Scenario::Audience).then(|| AudienceCfg {
            hot_guests: a.hot_guests,
            spread_guests: a.spread_guests,
            storm_window: Duration::from_secs(a.storm_window_s),
            guest_cap: a.guest_cap.unwrap_or(if a.attach.is_some() {
                3_000
            } else {
                a.hot_guests + a.spread_guests + 200
            }),
            cap_extra: a.cap_extra,
            pub_rate_per_s: a.pub_rate,
            pub_seconds: a.pub_probe_s,
            net_rate_per_s: a.pub_net_rate.unwrap_or(if a.attach.is_some() {
                100
            } else {
                a.pub_rate.saturating_mul(2)
            }),
            lb_refresh_s: a.lb_refresh_s,
            loopback: a.attach.is_none(),
            max_hot_fanout_p99_ms: a.max_hot_fanout_p99_ms,
            max_fanout_p99_ms: a.max_fanout_p99_ms,
            max_storm_p99_ms: a.max_storm_p99_ms,
        }),
    })
}

/// The attach flags of a run, validated: `None` for a local run. Nothing is read or resolved.
fn attach_spec(a: &RunArgs) -> Result<Option<AttachSpec>, String> {
    let Some(url) = &a.attach else {
        let stray = [
            (a.admin_url.is_some(), "--admin-url"),
            (a.api_key_file.is_some(), "--api-key-file"),
            (a.ticket_key_file.is_some(), "--ticket-key-file"),
            (a.kid.is_some(), "--kid"),
            (a.ca_cert.is_some(), "--ca-cert"),
            (a.insecure_skip_verify, "--insecure-skip-verify"),
            (a.server_stats_cmd.is_some(), "--server-stats-cmd"),
        ];
        if let Some((_, flag)) = stray.iter().find(|(given, _)| *given) {
            return Err(format!("{flag} only goes with --attach"));
        }
        return Ok(None);
    };
    if a.scenario == ScenarioArg::Crash {
        return Err("the crash scenario starts and kills the server itself, so it is local only; for a remote node use deploy/scripts/vps-crash-test.sh".to_owned());
    }
    if a.server_bin.is_some() || a.work_dir.is_some() {
        return Err("--attach never starts a server: drop --server-bin and --work-dir".to_owned());
    }
    AttachSpec::parse(&AttachArgs {
        attach: url.clone(),
        admin_url: a.admin_url.clone(),
        api_key_file: a.api_key_file.clone(),
        ticket_key_file: a.ticket_key_file.clone(),
        kid: a.kid.clone(),
        ca_cert: a.ca_cert.clone(),
        insecure_skip_verify: a.insecure_skip_verify,
    })
    .map(Some)
}

async fn cmd_run(args: RunArgs) -> Result<bool, String> {
    let command = std::env::args().skip(1).collect::<Vec<_>>().join(" ");
    let attach = attach_spec(&args)?;
    let mut cfg = build_cfg(&args, command)?;
    let mut sockets = cfg.games * 2 + cfg.idle_sockets + cfg.spectators + cfg.slow_spectators;
    let mut max_sockets = sockets + sockets / 5 + 200;
    if let Some(a) = &cfg.audience {
        // Guests, the cap probe and the public HTTP connections come on top of the players,
        // beside the handshake reserve (the server's config check).
        sockets += a.guest_cap + a.cap_extra + a.pub_rate_per_s as usize;
        max_sockets += a.guest_cap + 1024 + 2_000;
    }
    let held = sockets + sockets / 5 + 200;
    // A local run holds both ends of every socket, an attached one only its own.
    let needed = if attach.is_some() {
        held + 600
    } else {
        2 * held + 600
    };
    if let Some(soft) = proc::nofile_soft()
        && soft < needed as u64
    {
        return Err(format!(
            "the open-file limit is {soft}; this run needs about {needed} (run `ulimit -n {}` first)",
            needed.next_power_of_two()
        ));
    }
    if let Some(spec) = attach {
        if spec.trust == Trust::Insecure {
            eprintln!(
                "WARNING: --insecure-skip-verify: the server's certificate is NOT checked. \
                 Anyone between this host and the server can read and change the traffic. \
                 Use it for a self-signed test node only."
            );
        }
        let target = spec.target(false).await?;
        let baseline = preflight(&Api::new(target.admin, &target.api_key)).await?;
        cfg.verify.feed_baseline = baseline;
        cfg.user_offset = args
            .user_offset
            .unwrap_or_else(|| auto_user_offset(arena_server::conn::unix_ms()));
        cfg.attach = Some(spec.info());
        eprintln!(
            "attached to {}:{}, {baseline} is the last archived seq before this run, user ids from {}",
            spec.host,
            spec.port,
            cfg.user_offset + 1_000
        );
        let report = run(cfg, target, None).await?;
        return finish(&args, report);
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
    if let Some(a) = &cfg.audience {
        spec.max_guest_sockets = Some(a.guest_cap);
        spec.guest_per_ip = Some(
            args.guest_per_ip
                .unwrap_or(a.guest_cap + a.cap_extra + 1_000),
        );
        spec.max_guests_per_game = Some(
            args.max_guests_per_game
                .unwrap_or((a.hot_guests + a.spread_guests).max(2_000)),
        );
        spec.pub_rate_per_s = Some(a.net_rate_per_s);
        spec.pub_rate_burst = Some(a.net_rate_per_s.saturating_mul(2));
    }
    let generated = generate(&spec)?;
    let target = generated.target(false)?;
    let bin = args
        .server_bin
        .clone()
        .unwrap_or_else(|| PathBuf::from("target/release/arena"));
    let mut server = Server::new(&bin, &generated, &dir.join("server.log"));
    let ready = server.start(Duration::from_secs(120)).await?;
    eprintln!(
        "server ready after {} ms (pid {:?}), work dir {}",
        ready.as_millis(),
        server.pid(),
        dir.display()
    );
    let report = run(cfg, target, Some(server)).await?;
    finish(&args, report)
}

fn finish(args: &RunArgs, report: RunReport) -> Result<bool, String> {
    print!("{}", report.text());
    if let Some(path) = &args.report {
        let json = serde_json::to_string_pretty(&report).map_err(|e| e.to_string())?;
        std::fs::write(path, json).map_err(|e| format!("{}: {e}", path.display()))?;
    }
    Ok(report.ok)
}

/// `MS` or `MS:graceful`: one server stop the ledger does not know.
fn parse_kill(text: &str) -> Result<Kill, String> {
    let (ms, graceful) = match text.split_once(':') {
        Some((ms, "graceful")) => (ms, true),
        Some(_) => return Err(format!("--kill-at-ms {text:?} is not MS or MS:graceful")),
        None => (text, false),
    };
    let ms = ms
        .parse::<u64>()
        .map_err(|_| format!("--kill-at-ms {text:?} is not MS or MS:graceful"))?;
    Ok(Kill::at(ms, graceful))
}

async fn cmd_verify(args: VerifyArgs) -> Result<bool, String> {
    let text = std::fs::read_to_string(&args.ledger)
        .map_err(|e| format!("{}: {e}", args.ledger.display()))?;
    let (mut recs, mut kills) = read_ledger(&text)?;
    if !args.kill_at_ms.is_empty() {
        if !kills.is_empty() {
            return Err("the ledger already records server stops: --kill-at-ms is for a run that did not stop the server itself".to_owned());
        }
        let close_log = read_close_log(&text);
        for kill in &args.kill_at_ms {
            kills.push(parse_kill(kill)?);
        }
        kills.sort_by_key(|kill| kill.ms);
        for kill in &mut kills {
            if kill.graceful {
                println!(
                    "kill sent at {}: a graceful stop loses nothing, so that moment stands",
                    kill.ms
                );
                continue;
            }
            kill.death_ms = close_log.death_after(kill.ms);
            match kill.death_ms {
                Some(death) => println!(
                    "kill sent at {}: the server died at {death} (+{} ms), the first of a burst of closes",
                    kill.ms,
                    death - kill.ms
                ),
                None => println!(
                    "kill sent at {}: no burst of closes found after it, so that moment stands in for the death",
                    kill.ms
                ),
            }
        }
        assign_epochs(&mut recs, &kills);
    }
    let key = std::fs::read_to_string(&args.api_key_file)
        .map_err(|e| format!("{}: {e}", args.api_key_file.display()))?;
    let admin = match (&args.admin, &args.admin_url) {
        (Some(addr), _) => *addr,
        (None, Some(url)) => resolve_admin(url).await?,
        (None, None) => return Err("verify needs --admin or --admin-url".to_owned()),
    };
    let api = Api::new(admin, key.trim());
    let opts = Opts {
        loss_window_ms: args.loss_window_ms,
        rating_sample: args.rating_sample,
        feed_baseline: args
            .feed_baseline
            .unwrap_or_else(|| read_feed_baseline(&text)),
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

fn cmd_compare(args: &CompareArgs) -> Result<bool, String> {
    let read = |path: &PathBuf| -> Result<RunReport, String> {
        let text = std::fs::read_to_string(path).map_err(|e| format!("{}: {e}", path.display()))?;
        serde_json::from_str(&text).map_err(|e| format!("{}: {e}", path.display()))
    };
    let (base, run) = (read(&args.base)?, read(&args.run)?);
    let (b, r) = (&base.play.move_rtt, &run.play.move_rtt);
    if b.count == 0 || r.count == 0 {
        return Err("a report has no move round trips to compare".to_owned());
    }
    let ratio = r.p99_ms / b.p99_ms.max(0.001);
    let ok = ratio <= args.max_ratio || r.p99_ms - b.p99_ms <= args.slack_ms;
    println!(
        "move round trip p99: {} {:.1} ms vs {} {:.1} ms: {ratio:.2}x (limit {}x, or within {} ms) {}",
        run.scenario,
        r.p99_ms,
        base.scenario,
        b.p99_ms,
        args.max_ratio,
        args.slack_ms,
        if ok { "PASS" } else { "FAIL" }
    );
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
                spec.san = a.san;
                a.guests.apply(&mut spec);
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
            Cmd::Compare(a) => cmd_compare(&a),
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

#[cfg(test)]
mod tests {
    use super::*;

    fn run_args(extra: &[&str]) -> RunArgs {
        let mut argv = vec!["arena-bot", "run"];
        argv.extend_from_slice(extra);
        match Cli::try_parse_from(argv).unwrap().command {
            Cmd::Run(args) => *args,
            _ => unreachable!(),
        }
    }

    const ATTACH: [&str; 12] = [
        "--attach",
        "https://arena.example.org",
        "--admin-url",
        "http://127.0.0.1:19090",
        "--api-key-file",
        "api.key",
        "--ticket-key-file",
        "ticket-signing.key",
        "--kid",
        "portal-1",
        "--ca-cert",
        "ca.pem",
    ];

    fn attach_run(scenario: &str, extra: &[&str]) -> RunArgs {
        let mut argv = vec![scenario];
        argv.extend_from_slice(&ATTACH);
        argv.extend_from_slice(extra);
        run_args(&argv)
    }

    #[test]
    fn a_local_run_has_no_attach_flags_and_stray_ones_are_refused() {
        assert!(attach_spec(&run_args(&["games"])).unwrap().is_none());
        let error = attach_spec(&run_args(&["games", "--insecure-skip-verify"])).unwrap_err();
        assert!(error.contains("only goes with --attach"), "{error}");
        let error = attach_spec(&run_args(&["games", "--kid", "k"])).unwrap_err();
        assert!(error.contains("--kid only goes with --attach"), "{error}");
    }

    #[test]
    fn attach_accepts_the_scenarios_that_make_sense_remotely() {
        for scenario in ["games", "slow", "storm", "idle"] {
            let spec = attach_spec(&attach_run(scenario, &[])).unwrap().unwrap();
            assert_eq!(spec.host, "arena.example.org");
        }
    }

    #[test]
    fn attach_refuses_crash_and_a_server_binary() {
        let error = attach_spec(&attach_run("crash", &[])).unwrap_err();
        assert!(error.contains("vps-crash-test.sh"), "{error}");
        for extra in [["--server-bin", "arena"], ["--work-dir", "/tmp/x"]] {
            let error = attach_spec(&attach_run("games", &extra)).unwrap_err();
            assert!(error.contains("never starts a server"), "{error}");
        }
    }

    #[test]
    fn attach_needs_exactly_one_way_to_trust_the_server() {
        let mut argv = vec!["games"];
        argv.extend_from_slice(&ATTACH[..10]);
        let error = attach_spec(&run_args(&argv)).unwrap_err();
        assert!(error.contains("--ca-cert"), "{error}");
        argv.push("--insecure-skip-verify");
        let spec = attach_spec(&run_args(&argv)).unwrap().unwrap();
        assert_eq!(spec.trust, Trust::Insecure);
        argv.extend(["--ca-cert", "ca.pem"]);
        let error = attach_spec(&run_args(&argv)).unwrap_err();
        assert!(error.contains("exclude each other"), "{error}");
    }

    #[test]
    fn defer_verify_needs_a_ledger_and_verify_needs_one_admin() {
        assert!(Cli::try_parse_from(["arena-bot", "run", "games", "--defer-verify"]).is_err());
        assert!(
            Cli::try_parse_from([
                "arena-bot",
                "run",
                "games",
                "--defer-verify",
                "--ledger",
                "l.jsonl"
            ])
            .is_ok()
        );
        let verify = |extra: &[&str]| {
            let mut argv = vec![
                "arena-bot",
                "verify",
                "--ledger",
                "l",
                "--api-key-file",
                "k",
            ];
            argv.extend_from_slice(extra);
            Cli::try_parse_from(argv)
        };
        assert!(verify(&[]).is_err());
        assert!(verify(&["--admin-url", "http://127.0.0.1:1"]).is_ok());
        assert!(verify(&["--admin", "127.0.0.1:1"]).is_ok());
        assert!(
            verify(&[
                "--admin",
                "127.0.0.1:1",
                "--admin-url",
                "http://127.0.0.1:1"
            ])
            .is_err()
        );
    }

    #[test]
    fn kills_are_ms_or_ms_graceful() {
        assert_eq!(
            parse_kill("1700000000123").unwrap(),
            Kill::at(1_700_000_000_123, false)
        );
        assert!(parse_kill("5:graceful").unwrap().graceful);
        assert!(parse_kill("5:hard").is_err() && parse_kill("soon").is_err());
    }
}
