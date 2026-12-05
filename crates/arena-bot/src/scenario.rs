//! The scenarios: S1 idle sockets, S2 games, S4 crash and restart, S6 slow readers, S7 reconnect
//! storm, S8 audience (guests and the public API beside the players). Every scenario ends in the verifier; the report says what was measured and what
//! failed.

use std::collections::BTreeMap;
use std::io::Write;
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering::Relaxed};
use std::time::{Duration, Instant};

use arena_server::conn::unix_ms;
use futures_util::StreamExt;
use futures_util::stream;
use tokio::task::JoinSet;
use tokio::time::{sleep, timeout};

use crate::archive::{Archived, Metrics};
use crate::ctx::{Ctx, PlayCfg};
use crate::harness::Server;
use crate::hist::Hist;
use crate::ledger::{CloseLog, GameRec, Kill};
use crate::net::{OpenError, Target, https_get, open_at};
use crate::player::Player;
use crate::probe::ClientProbe;
use crate::report::*;
use crate::rest::Api;
use crate::stats::ServerProbe;
use crate::verify::{Opts, ServerFacts, Verifier, VerifyReport};
use crate::watcher::{self, Audience, GuestRole, Mode, guest_hello};

const PLAYER_BASE: u64 = 1_000;
const IDLE_BASE: u64 = 10_000_000;
const WATCH_BASE: u64 = 20_000_000;
const SLOW_BASE: u64 = 30_000_000;
const PROBE_BASE: u64 = 40_000_000;
const GUEST_BASE: u64 = 50_000_000;
/// The leaderboard refresh reads the store once per perf.
const PERFS: u64 = 5;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Scenario {
    Idle,
    Games,
    Crash,
    Slow,
    Storm,
    Audience,
}

impl Scenario {
    pub fn name(self) -> &'static str {
        match self {
            Scenario::Idle => "idle",
            Scenario::Games => "games",
            Scenario::Crash => "crash",
            Scenario::Slow => "slow",
            Scenario::Storm => "storm",
            Scenario::Audience => "audience",
        }
    }
}

#[derive(Clone, Debug)]
pub struct RunCfg {
    pub scenario: Scenario,
    pub play: PlayCfg,
    /// Concurrent games (two players each).
    pub games: usize,
    /// New sockets per second while ramping up.
    pub ramp_per_s: usize,
    /// Play time after the ramp; for `idle`, the time the sockets are held.
    pub duration: Duration,
    /// After `duration` no new game is started; games still running this long after that are
    /// resigned by their players.
    pub drain: Duration,
    /// `idle`: sockets. `storm`: idle sockets added to the players.
    pub idle_sockets: usize,
    pub spectators: usize,
    pub slow_spectators: usize,
    /// `crash`: the kill comes at a random time in this range after the ramp.
    pub crash_after: (Duration, Duration),
    /// `crash`: stop the server with SIGTERM (a deploy) instead of SIGKILL.
    pub graceful_restart: bool,
    /// `crash`: play on for this long after the server is ready again.
    pub post_crash: Duration,
    /// `storm`: when the storm starts after the ramp, how long the reconnects are spread over
    /// and how long clients get to come back.
    pub storm_after: Duration,
    pub storm_window: Duration,
    pub storm_deadline: Duration,
    /// `slow`: fail when a stalled socket that keeps talking is not closed either (the kernel's
    /// socket buffers decide how soon backpressure reaches the server's queue).
    pub require_noisy_close: bool,
    /// Fail when the move round trip p99 is above this (0: only report).
    pub max_move_p99_ms: f64,
    pub verify: Opts,
    pub ledger_path: Option<PathBuf>,
    pub sample_every: Duration,
    pub command: String,
    /// Added to every user id the bots use (attached runs: ids no earlier run used).
    pub user_offset: u64,
    /// A shell command that prints the server's `VmRSS:` line, its `/proc/PID/stat` line and
    /// `wal_bytes N` (see [`ProcStats::parse_output`]); the server's `/metrics` fill the rest.
    pub server_stats_cmd: Option<String>,
    /// Play and write the ledger, but check nothing: `arena-bot verify` does that later with the
    /// kills the bot could not see (a server stopped from outside).
    pub defer_verify: bool,
    /// The server of an attached run.
    pub attach: Option<AttachInfo>,
    /// `audience`: the guests, the probes and the pass limits.
    pub audience: Option<AudienceCfg>,
}

#[derive(Clone, Debug)]
pub struct AudienceCfg {
    /// Guests on the one hot game; they all join within `storm_window`.
    pub hot_guests: usize,
    /// Guests spread over the other live rated games.
    pub spread_guests: usize,
    pub storm_window: Duration,
    /// The server's `spectate.max_guest_sockets`; the cap probe tries `cap_extra` beyond it.
    pub guest_cap: usize,
    pub cap_extra: usize,
    /// The `/pub` probe: requests per second and for how long.
    pub pub_rate_per_s: u32,
    pub pub_seconds: u64,
    /// The server's `pub.rate_per_s` (per network) and `pub.lb_refresh_s`.
    pub net_rate_per_s: u32,
    pub lb_refresh_s: u64,
    /// The bot started the server on this host with raised per-address limits.
    pub loopback: bool,
    pub max_hot_fanout_p99_ms: f64,
    pub max_fanout_p99_ms: f64,
    pub max_storm_p99_ms: f64,
}

fn log(t0: Instant, message: &str) {
    eprintln!("[{:7.1}s] {message}", t0.elapsed().as_secs_f64());
}

async fn spawn_ramp(n: usize, per_s: usize, mut spawn: impl FnMut(usize)) {
    let step = (per_s / 10).max(1);
    for i in 0..n {
        spawn(i);
        if (i + 1) % step == 0 {
            sleep(Duration::from_millis(100)).await;
        }
    }
}

// ---- sampling -------------------------------------------------------------------------

async fn sample_loop(
    api: Api,
    probe: Arc<ServerProbe>,
    every: Duration,
    stop: Arc<AtomicBool>,
    t0: Instant,
) -> Vec<Sample> {
    let mut samples = Vec::new();
    loop {
        let metrics = api.metrics().await.ok();
        let m = |name: &str| metrics.as_ref().and_then(|m| m.sum(name));
        let read = probe.read(metrics.as_ref()).await;
        samples.push(Sample {
            t_s: t0.elapsed().as_secs_f64(),
            rss_kb: read.rss_kb,
            cpu_ticks: read.cpu_ticks,
            sockets: m("arena_conn_sockets"),
            games_live: m("arena_games_live"),
            journal_age_ms: m("arena_store_journal_age_ms"),
            wal_bytes: read.wal_bytes,
            moves_total: m("arena_game_moves_total"),
        });
        if stop.load(Relaxed) {
            return samples;
        }
        sleep(every).await;
    }
}

fn server_stats(samples: Vec<Sample>, metrics: &Metrics, before: &Metrics) -> ServerStats {
    let max = |f: fn(&Sample) -> Option<f64>| {
        samples
            .iter()
            .filter_map(f)
            .fold(None, |a: Option<f64>, v| Some(a.map_or(v, |a| a.max(v))))
    };
    let mut cpu = 0u64;
    let mut carry = 0u64;
    let mut last = 0u64;
    let mut any_cpu = false;
    for ticks in samples.iter().filter_map(|s| s.cpu_ticks) {
        any_cpu = true;
        if ticks < last {
            carry += last;
        }
        last = ticks;
        cpu = carry + ticks;
    }
    let rss: Vec<u64> = samples.iter().filter_map(|s| s.rss_kb).collect();
    ServerStats {
        rss_start_kb: rss.first().copied(),
        rss_peak_kb: rss.iter().copied().max(),
        rss_end_kb: rss.last().copied(),
        cpu_seconds: any_cpu.then(|| cpu as f64 / 100.0),
        wal_peak_bytes: samples.iter().filter_map(|s| s.wal_bytes).max(),
        journal_age_max_ms: max(|s| s.journal_age_ms),
        sockets_peak: max(|s| s.sockets),
        games_live_peak: max(|s| s.games_live),
        moves_total: max(|s| s.moves_total),
        commit_p50_ms: metrics.quantile_since("arena_store_commit_ms", 0.5, before),
        commit_p99_ms: metrics.quantile_since("arena_store_commit_ms", 0.99, before),
        move_handle_p50_ms: metrics
            .quantile_since("arena_move_handle_us", 0.5, before)
            .map(|us| us / 1_000.0),
        move_handle_p99_ms: metrics
            .quantile_since("arena_move_handle_us", 0.99, before)
            .map(|us| us / 1_000.0),
        samples: decimate(samples, 300),
    }
}

// ---- settling -------------------------------------------------------------------------

struct LedgerSink(std::io::BufWriter<std::fs::File>);

impl LedgerSink {
    fn write(&mut self, rec: &GameRec) {
        if let Ok(line) = serde_json::to_string(rec) {
            let _ = writeln!(self.0, "{line}");
        }
    }

    fn finish(&mut self, kills: &[Kill], close_log: &CloseLog, feed_baseline: u64) {
        let meta = serde_json::json!({"meta": {
            "kills": kills,
            "close_log": close_log,
            "feed_baseline": feed_baseline,
        }});
        let _ = writeln!(self.0, "{meta}");
        let _ = self.0.flush();
    }
}

type Pending = Vec<(GameRec, Instant)>;

/// Moves games whose result is in and whose views are done from the ledger into the verifier,
/// so a long run holds only live games in memory.
async fn settle_loop(
    ctx: Arc<Ctx>,
    api: Api,
    mut verifier: Verifier,
    mut sink: Option<LedgerSink>,
    stop: Arc<AtomicBool>,
) -> (Verifier, Pending, Option<LedgerSink>) {
    let mut pending: Pending = Vec::new();
    loop {
        let stopping = stop.load(Relaxed);
        let new = {
            let mut ledger = ctx.ledger();
            verifier.set_kills(ledger.kills.clone());
            ledger.take_settled(unix_ms(), 3_000, 120_000)
        };
        let mut work = std::mem::take(&mut pending);
        work.extend(new.into_iter().map(|rec| (rec, Instant::now())));
        let results: Vec<_> = stream::iter(work)
            .map(|(rec, first)| {
                let api = api.clone();
                async move {
                    let got = api.game(&rec.id).await;
                    (rec, first, got)
                }
            })
            .buffer_unordered(8)
            .collect()
            .await;
        for (rec, first, got) in results {
            match got {
                Ok(Some(arch)) => {
                    verifier.add(&rec, Some(&arch));
                    if let Some(sink) = sink.as_mut() {
                        sink.write(&rec);
                    }
                }
                Ok(None) | Err(_) if first.elapsed() < Duration::from_secs(30) && !stopping => {
                    pending.push((rec, first));
                }
                Ok(None) | Err(_) => pending.push((rec, first)),
            }
        }
        if stopping {
            return (verifier, pending, sink);
        }
        sleep(Duration::from_secs(1)).await;
    }
}

/// Checks games against the archive, waiting up to `wait` for a finished game to appear.
async fn check_all(
    api: &Api,
    verifier: &mut Verifier,
    sink: &mut Option<LedgerSink>,
    recs: Vec<GameRec>,
    wait: Duration,
) {
    let results: Vec<(GameRec, Option<Archived>, Option<String>)> = stream::iter(recs)
        .map(|rec| {
            let api = api.clone();
            async move {
                let begun = Instant::now();
                loop {
                    match api.game(&rec.id).await {
                        Ok(Some(arch)) => return (rec, Some(arch), None),
                        Ok(None) if rec.end.is_none() || begun.elapsed() > wait => {
                            return (rec, None, None);
                        }
                        Err(error) if begun.elapsed() > wait => return (rec, None, Some(error)),
                        _ => sleep(Duration::from_millis(400)).await,
                    }
                }
            }
        })
        .buffer_unordered(8)
        .collect()
        .await;
    for (rec, arch, error) in results {
        if let Some(error) = error {
            verifier.note(crate::ledger::Violation::new(
                'a',
                "api-error",
                Some(&rec.id),
                error,
            ));
        }
        verifier.add(&rec, arch.as_ref());
        if let Some(sink) = sink.as_mut() {
            sink.write(&rec);
        }
    }
}

/// What the server holds, fetched after the run.
pub async fn fetch_facts(
    api: &Api,
    sample: &[(u64, u8)],
    feed_baseline: u64,
) -> Result<ServerFacts, String> {
    let feed = api.feed_after(feed_baseline).await?;
    let mut live = api.live().await?;
    for _ in 0..6 {
        if live.games == 0 {
            break;
        }
        sleep(Duration::from_millis(500)).await;
        live = api.live().await?;
    }
    let metrics = api.metrics().await?;
    let rows: Vec<_> = stream::iter(sample.iter().copied())
        .map(|(user, perf)| {
            let api = api.clone();
            async move { ((user, perf), api.rating(user, perf).await) }
        })
        .buffer_unordered(8)
        .collect()
        .await;
    let mut ratings = BTreeMap::new();
    for (key, row) in rows {
        ratings.insert(key, row?);
    }
    Ok(ServerFacts {
        feed,
        live_games: live.games,
        ratings,
        metrics,
    })
}

/// The feed `seq` the run started after (0 for a ledger without one).
pub fn read_feed_baseline(text: &str) -> u64 {
    text.lines()
        .filter_map(|line| serde_json::from_str::<serde_json::Value>(line).ok())
        .find_map(|value| value.get("meta")?.get("feed_baseline")?.as_u64())
        .unwrap_or(0)
}

/// The unexpected socket closes and open-socket samples of the run (empty for a ledger without
/// them): what dates the real death of a server stopped from outside.
pub fn read_close_log(text: &str) -> CloseLog {
    text.lines()
        .filter_map(|line| serde_json::from_str::<serde_json::Value>(line).ok())
        .find_map(|value| serde_json::from_value(value.get("meta")?.get("close_log")?.clone()).ok())
        .unwrap_or_default()
}

/// Reads a ledger file (the JSON lines a run writes) back.
pub fn read_ledger(text: &str) -> Result<(Vec<GameRec>, Vec<Kill>), String> {
    let mut recs = Vec::new();
    let mut kills = Vec::new();
    for (n, line) in text
        .lines()
        .enumerate()
        .filter(|(_, l)| !l.trim().is_empty())
    {
        let value: serde_json::Value =
            serde_json::from_str(line).map_err(|e| format!("line {}: {e}", n + 1))?;
        if let Some(meta) = value.get("meta") {
            kills = serde_json::from_value(meta["kills"].clone())
                .map_err(|e| format!("line {}: {e}", n + 1))?;
        } else {
            recs.push(serde_json::from_value(value).map_err(|e| format!("line {}: {e}", n + 1))?);
        }
    }
    Ok((recs, kills))
}

/// `verify` on a ledger file and a running server.
pub async fn verify_ledger(
    api: &Api,
    recs: Vec<GameRec>,
    kills: Vec<Kill>,
    opts: Opts,
) -> Result<VerifyReport, String> {
    let created = recs.len() as u64;
    let baseline = opts.feed_baseline;
    let mut verifier = Verifier::new(opts, kills);
    let mut sink = None;
    check_all(api, &mut verifier, &mut sink, recs, Duration::from_secs(10)).await;
    let facts = fetch_facts(api, &verifier.rating_sample(), baseline).await?;
    Ok(verifier.finish(&facts, (&[], 0), created))
}

// ---- the run --------------------------------------------------------------------------

struct Extras {
    idle: Option<IdleStats>,
    crash: Option<CrashStats>,
    slow: Option<SlowStats>,
    storm: Option<StormStats>,
    audience: Option<AudienceStats>,
    failures: Vec<String>,
}

pub async fn run(
    cfg: RunCfg,
    target: Target,
    mut server: Option<Server>,
) -> Result<RunReport, String> {
    let t0 = Instant::now();
    let started_unix_ms = unix_ms();
    let ctx = Arc::new(Ctx::new(target.clone(), cfg.play.clone()));
    let api = Api::new(target.admin, &target.api_key);
    let metrics_before = api.metrics().await.unwrap_or_default();
    let pid = Arc::new(AtomicU32::new(
        server.as_ref().and_then(Server::pid).unwrap_or(0),
    ));
    let probe = Arc::new(ServerProbe::new(
        Arc::clone(&pid),
        server.as_ref().map(|s| s.db.clone()),
        cfg.server_stats_cmd.clone(),
    ));
    let client = ClientProbe::start(target.clone(), cfg.user_offset + PROBE_BASE);
    let sampler_stop = Arc::new(AtomicBool::new(false));
    let sampler = tokio::spawn(sample_loop(
        api.clone(),
        Arc::clone(&probe),
        cfg.sample_every,
        Arc::clone(&sampler_stop),
        t0,
    ));
    let sink = match &cfg.ledger_path {
        Some(path) => Some(LedgerSink(std::io::BufWriter::new(
            std::fs::File::create(path).map_err(|e| format!("{}: {e}", path.display()))?,
        ))),
        None => None,
    };
    let settle_stop = Arc::new(AtomicBool::new(false));
    let settler = tokio::spawn(settle_loop(
        Arc::clone(&ctx),
        api.clone(),
        Verifier::new(cfg.verify.clone(), Vec::new()),
        sink,
        Arc::clone(&settle_stop),
    ));
    let progress_stop = Arc::new(AtomicBool::new(false));
    let progress = {
        let (ctx, stop) = (Arc::clone(&ctx), Arc::clone(&progress_stop));
        tokio::spawn(async move {
            let mut tick = 0u64;
            while !stop.load(Relaxed) {
                sleep(Duration::from_secs(1)).await;
                let s = &ctx.stats;
                ctx.ledger()
                    .sample_open(unix_ms(), s.open.load(Relaxed).max(0) as u64);
                tick += 1;
                if !tick.is_multiple_of(10) {
                    continue;
                }
                log(
                    t0,
                    &format!(
                        "sockets {} games open {} moves sent {} acked {} rtt p99 {:.1} ms",
                        s.open.load(Relaxed),
                        ctx.ledger().open_games(),
                        s.moves_sent.load(Relaxed),
                        s.moves_acked.load(Relaxed),
                        s.rtt.summary().p99_ms
                    ),
                );
            }
        })
    };

    let ramp_started = Instant::now();
    let extras = match cfg.scenario {
        Scenario::Idle => run_idle(&cfg, &ctx, &api, &probe, t0, ramp_started).await,
        Scenario::Audience => run_audience(&cfg, &ctx, &api, t0).await?,
        _ => run_games(&cfg, &ctx, &mut server, &pid, t0).await?,
    };
    let mut extras = extras;

    log(
        t0,
        if cfg.defer_verify {
            "run finished, writing the ledger"
        } else {
            "run finished, verifying"
        },
    );
    settle_stop.store(true, Relaxed);
    let (mut verifier, pending, mut sink) = settler.await.map_err(|e| format!("settler: {e}"))?;
    let mut recs: Vec<GameRec> = pending.into_iter().map(|(rec, _)| rec).collect();
    recs.extend(ctx.ledger().drain());
    verifier.set_kills(ctx.ledger().kills.clone());
    let kills = ctx.ledger().kills.clone();
    let close_log = ctx.ledger().close_log.clone();
    let created = ctx.ledger().created();
    let (facts, verify) = if cfg.defer_verify {
        if let Some(sink) = sink.as_mut() {
            for rec in &recs {
                sink.write(rec);
            }
            sink.finish(&kills, &close_log, cfg.verify.feed_baseline);
        }
        let facts = ServerFacts {
            metrics: api.metrics().await.unwrap_or_default(),
            ..ServerFacts::default()
        };
        (facts, VerifyReport::default())
    } else {
        check_all(
            &api,
            &mut verifier,
            &mut sink,
            recs,
            Duration::from_secs(20),
        )
        .await;
        let (online, online_total) = {
            let ledger = ctx.ledger();
            (ledger.violations().0.to_vec(), ledger.violations().1)
        };
        if let Some(sink) = sink.as_mut() {
            sink.finish(&kills, &close_log, cfg.verify.feed_baseline);
        }
        let facts = fetch_facts(&api, &verifier.rating_sample(), cfg.verify.feed_baseline).await?;
        let verify = verifier.finish(&facts, (&online, online_total), created);
        (facts, verify)
    };

    sampler_stop.store(true, Relaxed);
    progress_stop.store(true, Relaxed);
    progress.abort();
    let samples = sampler.await.map_err(|e| format!("sampler: {e}"))?;
    let server_stats = server_stats(samples, &facts.metrics, &metrics_before);
    let client = client.finish().await;
    if let Some(server) = server.as_mut() {
        match server.stop(Duration::from_secs(60)).await {
            Ok(true) => {}
            Ok(false) => extras
                .failures
                .push("the server did not exit cleanly after SIGTERM".to_owned()),
            Err(error) => extras
                .failures
                .push(format!("stopping the server: {error}")),
        }
    }

    let stats = &ctx.stats;
    let wall = t0.elapsed().as_secs_f64();
    let rtt = stats.rtt.summary();
    if cfg.max_move_p99_ms > 0.0 && rtt.count > 0 && rtt.p99_ms > cfg.max_move_p99_ms {
        extras.failures.push(format!(
            "move round trip p99 {:.1} ms is above the limit {} ms",
            rtt.p99_ms, cfg.max_move_p99_ms
        ));
    }
    if stats.parse_errors.load(Relaxed) > 0 {
        extras.failures.push(format!(
            "{} frames from the server could not be parsed",
            stats.parse_errors.load(Relaxed)
        ));
    }
    let connects = stats.connects.load(Relaxed);
    let report = RunReport {
        scenario: cfg.scenario.name().to_owned(),
        command: cfg.command.clone(),
        seed: cfg.play.seed,
        started_unix_ms,
        wall_s: wall,
        host: Host {
            os: std::env::consts::OS.to_owned(),
            arch: std::env::consts::ARCH.to_owned(),
            cpus: std::thread::available_parallelism().map_or(1, std::num::NonZero::get),
        },
        attach: cfg.attach.clone(),
        client,
        sockets: SocketStats {
            peak_open: stats.open_peak.load(Relaxed),
            connects,
            connect_failures: stats.connect_failures.load(Relaxed),
            login_rejects: stats.login_rejects.load(Relaxed),
            reconnects: stats.reconnects.load(Relaxed),
            closes: stats.closes.lock().map(|m| m.clone()).unwrap_or_default(),
            connect_ms: stats.connect_ms.summary(),
            handshakes_per_s: connects as f64
                / extras
                    .idle
                    .as_ref()
                    .map_or_else(|| ramp_started.elapsed().as_secs_f64(), |i| i.ramp_s)
                    .max(0.001),
        },
        play: PlayStats {
            games_created: created,
            games_ended_seen: stats.games_ended.load(Relaxed),
            moves_sent: stats.moves_sent.load(Relaxed),
            moves_acked: stats.moves_acked.load(Relaxed),
            moves_per_s: stats.moves_acked.load(Relaxed) as f64 / wall.max(0.001),
            move_rtt: rtt,
            server_errs: stats.errs.lock().map(|m| m.clone()).unwrap_or_default(),
            parse_errors: stats.parse_errors.load(Relaxed),
            mirror_errors: stats.mirror_errors.load(Relaxed),
            rating_frames: stats.rating_frames.load(Relaxed),
        },
        server: server_stats,
        idle: extras.idle,
        crash: extras.crash.map(|mut c| {
            c.live_at_kill_outcomes = verify.live_at_kill_outcomes.clone();
            c
        }),
        slow: extras.slow,
        storm: extras.storm,
        audience: extras.audience,
        ok: (cfg.defer_verify || verify.ok) && extras.failures.is_empty(),
        failures: extras.failures,
        verify_deferred: cfg.defer_verify,
        verify,
    };
    Ok(report)
}

async fn run_idle(
    cfg: &RunCfg,
    ctx: &Arc<Ctx>,
    api: &Api,
    probe: &ServerProbe,
    t0: Instant,
    ramp_started: Instant,
) -> Extras {
    let n = cfg.idle_sockets;
    let rss_now = || async { probe.read(api.metrics().await.ok().as_ref()).await.rss_kb };
    let rss0 = rss_now().await;
    let mut set = JoinSet::new();
    spawn_ramp(n, cfg.ramp_per_s, |i| {
        set.spawn(watcher::run(
            Arc::clone(ctx),
            cfg.user_offset + IDLE_BASE + i as u64,
            Mode::Idle,
        ));
    })
    .await;
    let limit = Instant::now() + Duration::from_secs(60);
    while (ctx.stats.connects.load(Relaxed) as usize) < n && Instant::now() < limit {
        sleep(Duration::from_millis(100)).await;
    }
    let ramp_s = ramp_started.elapsed().as_secs_f64();
    log(
        t0,
        &format!(
            "{} sockets open after {ramp_s:.1} s; holding",
            ctx.stats.open.load(Relaxed)
        ),
    );
    sleep(cfg.duration).await;
    let rss1 = rss_now().await;
    let connected = ctx.stats.connects.load(Relaxed);
    let mut failures = Vec::new();
    if (connected as usize) < n {
        failures.push(format!("only {connected} of {n} sockets connected"));
    }
    let closed = ctx.stats.idle_unexpected_closes.load(Relaxed);
    if closed > 0 {
        failures.push(format!(
            "{closed} idle sockets were closed by the server during the hold"
        ));
    }
    ctx.hard_stop.store(true, Relaxed);
    let _ = timeout(Duration::from_secs(20), async {
        while set.join_next().await.is_some() {}
    })
    .await;
    set.abort_all();
    Extras {
        idle: Some(IdleStats {
            sockets: n as u64,
            connected,
            ramp_s,
            rss_per_socket_kb: rss0
                .zip(rss1)
                .map(|(a, b)| b.saturating_sub(a) as f64 / n.max(1) as f64),
        }),
        crash: None,
        slow: None,
        storm: None,
        audience: None,
        failures,
    }
}

/// Stops the seeking, lets the running games finish within `cfg.drain`, then resigns what is
/// left; ends with the hard stop set.
async fn drain_players(
    cfg: &RunCfg,
    ctx: &Ctx,
    players: &mut JoinSet<()>,
    failures: &mut Vec<String>,
    t0: Instant,
) {
    log(t0, "no new games; letting the running ones finish");
    ctx.stop_seeking.store(true, Relaxed);
    let finished = timeout(cfg.drain, async {
        while players.join_next().await.is_some() {}
    })
    .await;
    if finished.is_err() {
        log(t0, "drain time is over: resigning what is left");
        ctx.hard_stop.store(true, Relaxed);
        let more = timeout(Duration::from_secs(60), async {
            while players.join_next().await.is_some() {}
        })
        .await;
        if more.is_err() {
            failures.push(format!(
                "{} players did not finish after the hard stop",
                players.len()
            ));
            players.abort_all();
        }
    }
    ctx.hard_stop.store(true, Relaxed);
}

async fn run_games(
    cfg: &RunCfg,
    ctx: &Arc<Ctx>,
    server: &mut Option<Server>,
    pid: &Arc<AtomicU32>,
    t0: Instant,
) -> Result<Extras, String> {
    let mut failures = Vec::new();
    let mut players = JoinSet::new();
    let mut extras_set = JoinSet::new();
    spawn_ramp(cfg.games * 2, cfg.ramp_per_s, |i| {
        let player = Player::new(Arc::clone(ctx), cfg.user_offset + PLAYER_BASE + i as u64, i);
        players.spawn(player.run());
    })
    .await;
    let storm_idle = if cfg.scenario == Scenario::Storm {
        cfg.idle_sockets
    } else {
        0
    };
    let watch = cfg.spectators;
    let slow = if cfg.scenario == Scenario::Slow {
        cfg.slow_spectators
    } else {
        0
    };
    for i in 0..storm_idle {
        extras_set.spawn(watcher::run(
            Arc::clone(ctx),
            cfg.user_offset + IDLE_BASE + i as u64,
            Mode::Idle,
        ));
    }
    for i in 0..watch {
        extras_set.spawn(watcher::run(
            Arc::clone(ctx),
            cfg.user_offset + WATCH_BASE + i as u64,
            Mode::Watch,
        ));
    }
    for i in 0..slow {
        extras_set.spawn(watcher::run(
            Arc::clone(ctx),
            cfg.user_offset + SLOW_BASE + i as u64,
            Mode::Slow,
        ));
    }
    log(
        t0,
        &format!(
            "{} players started, {} sockets open",
            cfg.games * 2,
            ctx.stats.open.load(Relaxed)
        ),
    );

    let mut crash = None;
    let mut storm = None;
    match cfg.scenario {
        Scenario::Crash => {
            let server = server
                .as_mut()
                .ok_or("the crash scenario needs --server-bin")?;
            let (lo, hi) = cfg.crash_after;
            let spread = hi.saturating_sub(lo).as_millis() as u64;
            let wait =
                lo + Duration::from_millis(crate::rng::mix(cfg.play.seed, 99, 1) % spread.max(1));
            log(
                t0,
                &format!("killing the server in {:.0} s", wait.as_secs_f64()),
            );
            sleep(wait).await;
            let open_at_kill = ctx.stats.open.load(Relaxed).max(0) as u64;
            let graceful = cfg.graceful_restart;
            let kill_ms = if graceful {
                let at = unix_ms();
                if !server.stop(Duration::from_secs(60)).await? {
                    failures.push("the server did not exit cleanly after SIGTERM".to_owned());
                }
                at
            } else {
                server.kill().await?
            };
            ctx.ledger().mark_kill(kill_ms, graceful);
            ctx.epoch.fetch_add(1, Relaxed);
            *ctx.kill_at
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner) = Some(Instant::now());
            log(
                t0,
                "server killed (SIGKILL); restarting on the same data directory",
            );
            let ready = server.start(Duration::from_secs(120)).await?;
            pid.store(server.pid().unwrap_or(0), Relaxed);
            log(
                t0,
                &format!("server ready again after {} ms", ready.as_millis()),
            );
            let limit = Instant::now() + Duration::from_secs(90);
            while ctx.stats.kill_reconnected.load(Relaxed) * 100 < open_at_kill * 98
                && Instant::now() < limit
            {
                sleep(Duration::from_millis(200)).await;
            }
            let back = ctx.stats.kill_reconnected.load(Relaxed);
            if back * 100 < open_at_kill * 98 {
                failures.push(format!(
                    "only {back} of {open_at_kill} sockets came back within 90 s of the restart"
                ));
            }
            crash = Some(CrashStats {
                kill_unix_ms: kill_ms,
                sockets_open_at_kill: open_at_kill,
                restart_to_ready_ms: ready.as_millis() as u64,
                reconnected: back,
                reconnect_ms: ctx.stats.kill_ms.summary(),
                live_at_kill_outcomes: BTreeMap::new(),
            });
            sleep(cfg.post_crash).await;
        }
        Scenario::Storm => {
            sleep(cfg.storm_after).await;
            let total = ctx.stats.open.load(Relaxed).max(0) as u64;
            let (fail0, rej0) = (
                ctx.stats.connect_failures.load(Relaxed),
                ctx.stats.login_rejects.load(Relaxed),
            );
            ctx.storm_window_ms
                .store(cfg.storm_window.as_millis() as u64, Relaxed);
            *ctx.storm_at
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner) = Some(Instant::now());
            log(
                t0,
                &format!(
                    "storm: {total} sockets drop and reconnect within {:.0} s",
                    cfg.storm_window.as_secs_f64()
                ),
            );
            ctx.storm.send_modify(|generation| *generation += 1);
            let limit = Instant::now() + cfg.storm_window + cfg.storm_deadline;
            while ctx.stats.storm_reconnected.load(Relaxed) < total && Instant::now() < limit {
                sleep(Duration::from_millis(200)).await;
            }
            let back = ctx.stats.storm_reconnected.load(Relaxed);
            if back < total {
                failures.push(format!(
                    "only {back} of {total} sockets came back after the storm"
                ));
            }
            storm = Some(StormStats {
                sockets: total,
                window_s: cfg.storm_window.as_secs_f64(),
                reconnected: back,
                reconnect_ms: ctx.stats.storm_ms.summary(),
                connect_failures: ctx.stats.connect_failures.load(Relaxed) - fail0,
                login_rejects: ctx.stats.login_rejects.load(Relaxed) - rej0,
            });
            sleep(cfg.duration.saturating_sub(cfg.storm_after)).await;
        }
        _ => sleep(cfg.duration).await,
    }

    drain_players(cfg, ctx, &mut players, &mut failures, t0).await;
    let _ = timeout(Duration::from_secs(30), async {
        while extras_set.join_next().await.is_some() {}
    })
    .await;
    extras_set.abort_all();

    let s = &ctx.stats;
    let slow_stats = (cfg.scenario == Scenario::Slow).then(|| SlowStats {
        stalled: s.slow_stalled.load(Relaxed),
        closed_4408: s.slow_closed_4408.load(Relaxed),
        closed_other: s.slow_closed_other.load(Relaxed),
        not_closed: s.slow_not_closed.load(Relaxed),
        healthy_closed_4408: s.unexpected_4408.load(Relaxed),
        silent_stalled: s.silent_stalled.load(Relaxed),
        silent_closed_4408: s.silent_closed_4408.load(Relaxed),
        silent_closed_other: s.silent_closed_other.load(Relaxed),
        silent_not_closed: s.silent_not_closed.load(Relaxed),
    });
    if let Some(slow) = &slow_stats {
        if slow.stalled == 0 {
            failures.push("no client stalled: the scenario measured nothing".to_owned());
        }
        if slow.silent_not_closed + slow.silent_closed_other > 0 {
            failures.push(format!(
                "{} silent stalled sockets were not closed with 4408 by the idle sweep",
                slow.silent_not_closed + slow.silent_closed_other
            ));
        }
        let noisy_open = slow.not_closed - slow.silent_not_closed.min(slow.not_closed);
        if noisy_open > 0 && cfg.require_noisy_close {
            failures.push(format!("{noisy_open} slow readers that kept their connection busy were never closed (backpressure)"));
        }
        if slow.healthy_closed_4408 > 0 {
            failures.push(format!(
                "{} healthy sockets were closed as slow (4408)",
                slow.healthy_closed_4408
            ));
        }
    }
    Ok(Extras {
        idle: None,
        crash,
        slow: slow_stats,
        storm,
        audience: None,
        failures,
    })
}

// ---- S8 audience --------------------------------------------------------------------------

#[derive(serde::Deserialize)]
struct LiveList {
    games: Vec<LiveGame>,
}

#[derive(serde::Deserialize)]
struct LiveGame {
    id: String,
    ply: u32,
}

/// Picks the hot game and the spread list from `/pub/v1/live` once a second, as a viewer
/// would. The hot game changes when it ends (a guest saw its `end`) or has been missing from
/// the list for 10 polls; the newest game that is under way (two plies) takes its place.
async fn control_loop(target: Target, aud: Arc<Audience>, stop: Arc<AtomicBool>) -> u64 {
    let mut hot_games = 0u64;
    let mut missing = 0u32;
    while !stop.load(Relaxed) {
        if let Ok((200, body)) = https_get(&target, "/pub/v1/live").await
            && let Ok(live) = serde_json::from_str::<LiveList>(&body)
        {
            let open: Vec<&LiveGame> = live
                .games
                .iter()
                .filter(|g| !aud.has_ended(&g.id))
                .collect();
            let mut hot = aud
                .hot
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            let listed = hot
                .as_ref()
                .is_some_and(|h| open.iter().any(|g| g.id == *h));
            missing = if listed { 0 } else { missing + 1 };
            let replace = match hot.as_ref() {
                None => true,
                Some(h) => aud.has_ended(h) || missing >= 10,
            };
            if replace && let Some(next) = open.iter().filter(|g| g.ply >= 2).min_by_key(|g| g.ply)
            {
                *hot = Some(next.id.clone());
                hot_games += 1;
                missing = 0;
            }
            let spread: Vec<String> = open
                .iter()
                .filter(|g| hot.as_ref() != Some(&g.id))
                .map(|g| g.id.clone())
                .collect();
            drop(hot);
            *aud.spread
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner) = spread;
        }
        sleep(Duration::from_secs(1)).await;
    }
    hot_games
}

enum Probed {
    Accepted(Box<crate::net::Ws>),
    Refused,
    Failed,
}

/// Opens guest sockets until `cap_extra` beyond the cap; exactly `cap_extra` must be refused.
async fn cap_probe(ctx: &Ctx, api: &Api, aud: &Audience, a: &AudienceCfg) -> CapProbe {
    let open_before = api
        .metrics()
        .await
        .ok()
        .and_then(|m| m.get("arena_conn_guest_sockets"))
        .map_or_else(|| aud.stats.open.load(Relaxed).max(0) as u64, |v| v as u64);
    let tried = (a.guest_cap as u64).saturating_sub(open_before) + a.cap_extra as u64;
    let results: Vec<Probed> = stream::iter(0..tried)
        .map(|_| async {
            match open_at(&ctx.target, "/watch", None).await {
                Ok(mut ws) => match guest_hello(&mut ws).await {
                    Ok(_) => Probed::Accepted(Box::new(ws)),
                    Err(Some(4503)) => Probed::Refused,
                    Err(_) => Probed::Failed,
                },
                Err(OpenError::Status(503)) => Probed::Refused,
                Err(_) => Probed::Failed,
            }
        })
        .buffer_unordered(128)
        .collect()
        .await;
    let mut probe = CapProbe {
        cap: a.guest_cap as u64,
        open_before,
        tried,
        ..CapProbe::default()
    };
    let mut held = Vec::new();
    for result in results {
        match result {
            Probed::Accepted(ws) => {
                probe.accepted += 1;
                held.push(ws);
            }
            Probed::Refused => probe.refused += 1,
            Probed::Failed => probe.failed += 1,
        }
    }
    for mut ws in held {
        let _ = ws.close(None).await;
    }
    probe
}

/// `rate_per_s` public requests a second for `seconds` over the live list, a leaderboard, the
/// seasons and games that ended at least 5 s ago; the store must only be read by the refreshes
/// and the first miss of each game.
async fn pub_probe(ctx: &Ctx, api: &Api, aud: &Audience, a: &AudienceCfg) -> PubProbe {
    let games: Vec<String> = aud
        .ended
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .order
        .iter()
        .filter(|(_, at)| at.elapsed() > Duration::from_secs(5))
        .take(8)
        .map(|(g, _)| g.clone())
        .collect();
    let mut paths: Vec<String> = [
        "/pub/v1/live",
        "/pub/v1/leaderboard/blitz",
        "/pub/v1/seasons",
    ]
    .map(str::to_owned)
    .to_vec();
    paths.extend(games.iter().map(|g| format!("/pub/v1/games/{g}")));
    let reads = |m: &Metrics| m.get("arena_pub_store_reads_total").unwrap_or(0.0) as u64;
    let before = api.metrics().await.unwrap_or_default();
    let latency = Arc::new(Hist::new());
    let total = u64::from(a.pub_rate_per_s) * a.pub_seconds;
    let mut tick = tokio::time::interval(Duration::from_secs(1) / a.pub_rate_per_s.max(1));
    let mut set = JoinSet::new();
    let began = Instant::now();
    for i in 0..total {
        tick.tick().await;
        let (target, path, latency) = (
            ctx.target.clone(),
            paths[i as usize % paths.len()].clone(),
            Arc::clone(&latency),
        );
        set.spawn(async move {
            let sent = Instant::now();
            let result = https_get(&target, &path).await;
            latency.record(sent.elapsed());
            result.map_or_else(|_| "error".to_owned(), |(status, _)| status.to_string())
        });
    }
    let mut statuses = BTreeMap::new();
    let _ = timeout(Duration::from_secs(30), async {
        while let Some(done) = set.join_next().await {
            *statuses
                .entry(done.unwrap_or_else(|_| "error".to_owned()))
                .or_insert(0) += 1;
        }
    })
    .await;
    set.abort_all();
    let seconds = began.elapsed().as_secs_f64();
    let after = api.metrics().await.unwrap_or_default();
    let store_reads = reads(&after).saturating_sub(reads(&before));
    let window = seconds.ceil() as u64;
    PubProbe {
        rate_per_s: a.pub_rate_per_s,
        seconds,
        net_rate_per_s: a.net_rate_per_s,
        requests: total,
        statuses,
        latency: latency.summary(),
        games_probed: games.len() as u64,
        store_reads,
        // A refresh may start on each side of the window; a probed game is missed once and
        // whatever its answer, cached for at least 5 s.
        store_reads_allowed: PERFS * (window / a.lb_refresh_s.max(1) + 2)
            + games.len() as u64 * (window / 5 + 1),
        store_reads_per_s: store_reads as f64 / seconds.max(0.001),
    }
}

async fn run_audience(
    cfg: &RunCfg,
    ctx: &Arc<Ctx>,
    api: &Api,
    t0: Instant,
) -> Result<Extras, String> {
    let a = cfg
        .audience
        .as_ref()
        .ok_or("the audience scenario needs its settings")?;
    let mut failures = Vec::new();
    let aud = Arc::new(Audience::default());
    let mut players = JoinSet::new();
    spawn_ramp(cfg.games * 2, cfg.ramp_per_s, |i| {
        let player = Player::new(Arc::clone(ctx), cfg.user_offset + PLAYER_BASE + i as u64, i);
        players.spawn(player.run());
    })
    .await;
    let control_stop = Arc::new(AtomicBool::new(false));
    let controller = tokio::spawn(control_loop(
        ctx.target.clone(),
        Arc::clone(&aud),
        Arc::clone(&control_stop),
    ));
    let limit = Instant::now() + Duration::from_secs(60);
    let has_hot = || {
        aud.hot
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .is_some()
    };
    while !has_hot() && Instant::now() < limit {
        sleep(Duration::from_millis(200)).await;
    }
    let mut guests = JoinSet::new();
    let mut storm = JoinStorm {
        guests: a.hot_guests as u64,
        window_s: a.storm_window.as_secs_f64(),
        ..JoinStorm::default()
    };
    let (mut cap, mut public) = (CapProbe::default(), PubProbe::default());
    if has_hot() {
        log(
            t0,
            &format!(
                "join storm: {} guests on one game within {:.0} s",
                a.hot_guests,
                a.storm_window.as_secs_f64()
            ),
        );
        let storm_at = Instant::now();
        let per_s = (a.hot_guests as f64 / a.storm_window.as_secs_f64().max(0.1)).ceil() as usize;
        spawn_ramp(a.hot_guests, per_s, |i| {
            guests.spawn(watcher::guest(
                Arc::clone(ctx),
                Arc::clone(&aud),
                cfg.user_offset + GUEST_BASE + i as u64,
                GuestRole::Hot,
            ));
        })
        .await;
        let deadline = storm_at + a.storm_window + Duration::from_secs(10);
        while (aud.stats.storm_full.load(Relaxed) as usize) < a.hot_guests
            && Instant::now() < deadline
        {
            sleep(Duration::from_millis(100)).await;
        }
        storm.got_full = aud.stats.storm_full.load(Relaxed);
        storm.full_ms = aud.stats.storm_full_ms.summary();
        log(
            t0,
            &format!(
                "{} of {} got full (p99 {:.0} ms); {} guests over the other games",
                storm.got_full, a.hot_guests, storm.full_ms.p99_ms, a.spread_guests
            ),
        );
        spawn_ramp(a.spread_guests, cfg.ramp_per_s, |i| {
            guests.spawn(watcher::guest(
                Arc::clone(ctx),
                Arc::clone(&aud),
                cfg.user_offset + GUEST_BASE + (a.hot_guests + i) as u64,
                GuestRole::Spread,
            ));
        })
        .await;
        sleep(cfg.duration).await;
        log(t0, "cap probe");
        cap = cap_probe(ctx, api, &aud, a).await;
        log(
            t0,
            &format!(
                "cap probe: {} tried, {} refused; /pub probe at {}/s for {} s",
                cap.tried, cap.refused, a.pub_rate_per_s, a.pub_seconds
            ),
        );
        public = pub_probe(ctx, api, &aud, a).await;
    } else {
        failures.push("no rated game was listed by /pub/v1/live within 60 s".to_owned());
    }
    drain_players(cfg, ctx, &mut players, &mut failures, t0).await;
    let _ = timeout(Duration::from_secs(30), async {
        while guests.join_next().await.is_some() {}
    })
    .await;
    guests.abort_all();
    control_stop.store(true, Relaxed);
    let hot_games = controller.await.unwrap_or(0);

    let s = &aud.stats;
    let stats = AudienceStats {
        loopback: a.loopback,
        hot_guests: a.hot_guests as u64,
        spread_guests: a.spread_guests as u64,
        hot_games,
        guests_peak: s.open_peak.load(Relaxed),
        guest_connects: s.connects.load(Relaxed),
        guest_connect_failures: s.connect_failures.load(Relaxed),
        guest_refused: s.refused.load(Relaxed),
        frames: s.frames.load(Relaxed),
        parse_errors: s.parse_errors.load(Relaxed),
        violations: s.violations.load(Relaxed),
        violation_examples: s.examples.lock().map(|e| e.clone()).unwrap_or_default(),
        fanout_hot: s.fanout_hot.summary(),
        fanout_all: s.fanout_all.summary(),
        closes: s.closes.lock().map(|m| m.clone()).unwrap_or_default(),
        closed_4408: s.closed_4408.load(Relaxed),
        errs: s.errs.lock().map(|m| m.clone()).unwrap_or_default(),
        storm,
        cap,
        public,
    };
    failures.extend(audience_failures(&stats, a));
    Ok(Extras {
        idle: None,
        crash: None,
        slow: None,
        storm: None,
        audience: Some(stats),
        failures,
    })
}

/// The pass criteria of S8.
fn audience_failures(st: &AudienceStats, a: &AudienceCfg) -> Vec<String> {
    let mut failures = Vec::new();
    let mut check = |ok: bool, what: String| {
        if !ok {
            failures.push(what);
        }
    };
    check(
        st.violations == 0,
        format!("{} v gaps or duplicates among the guests", st.violations),
    );
    check(
        st.parse_errors == 0,
        format!("{} guest frames could not be parsed", st.parse_errors),
    );
    check(
        st.fanout_hot.count > 0 && st.fanout_hot.p99_ms <= a.max_hot_fanout_p99_ms,
        format!(
            "hot game fan-out p99 {:.1} ms over {} moves (limit {} ms)",
            st.fanout_hot.p99_ms, st.fanout_hot.count, a.max_hot_fanout_p99_ms
        ),
    );
    check(
        st.fanout_all.count > 0 && st.fanout_all.p99_ms <= a.max_fanout_p99_ms,
        format!(
            "fan-out p99 {:.1} ms over {} moves (limit {} ms)",
            st.fanout_all.p99_ms, st.fanout_all.count, a.max_fanout_p99_ms
        ),
    );
    check(
        st.closed_4408 == 0,
        format!(
            "{} reading guests were closed as slow (4408)",
            st.closed_4408
        ),
    );
    check(
        st.storm.got_full == st.storm.guests && st.storm.full_ms.p99_ms <= a.max_storm_p99_ms,
        format!(
            "join storm: {} of {} guests got full, p99 {:.0} ms (limit {} ms)",
            st.storm.got_full, st.storm.guests, st.storm.full_ms.p99_ms, a.max_storm_p99_ms
        ),
    );
    check(
        st.cap.refused == a.cap_extra as u64 && st.cap.failed == 0,
        format!(
            "cap probe: {} of {} refused and {} failed, expected exactly {} refused",
            st.cap.refused, st.cap.tried, st.cap.failed, a.cap_extra
        ),
    );
    let p = &st.public;
    let limited = p.statuses.get("429").copied().unwrap_or(0);
    let expect_429 = p.rate_per_s > p.net_rate_per_s;
    let other: u64 = p
        .statuses
        .iter()
        .filter(|(code, _)| !matches!(code.as_str(), "200" | "429"))
        .map(|(_, n)| n)
        .sum();
    check(
        other == 0,
        format!("/pub probe: unexpected answers {:?}", p.statuses),
    );
    check(
        if expect_429 {
            limited > 0
        } else {
            limited == 0
        },
        format!(
            "/pub probe at {}/s against a per-network rate of {}/s: {limited} answers 429",
            p.rate_per_s, p.net_rate_per_s
        ),
    );
    check(
        p.store_reads <= p.store_reads_allowed,
        format!(
            "/pub probe: {} store reads, more than the {} the refreshes and cache misses allow",
            p.store_reads, p.store_reads_allowed
        ),
    );
    failures
}
