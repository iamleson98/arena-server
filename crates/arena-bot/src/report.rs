//! The JSON report of a run and its short text form. The numbers are measurements of one run on
//! one box; `docs/CAPACITY.md` records them (with box, date and command) only when a human or
//! the CI artifact vouches for them.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

use crate::hist::Percentiles;
use crate::probe::ClientStats;
use crate::verify::VerifyReport;

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct Sample {
    pub t_s: f64,
    pub rss_kb: Option<u64>,
    pub cpu_ticks: Option<u64>,
    pub sockets: Option<f64>,
    pub games_live: Option<f64>,
    pub journal_age_ms: Option<f64>,
    pub wal_bytes: Option<u64>,
    pub moves_total: Option<f64>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct ServerStats {
    pub rss_start_kb: Option<u64>,
    pub rss_peak_kb: Option<u64>,
    pub rss_end_kb: Option<u64>,
    pub cpu_seconds: Option<f64>,
    pub wal_peak_bytes: Option<u64>,
    pub journal_age_max_ms: Option<f64>,
    pub sockets_peak: Option<f64>,
    pub games_live_peak: Option<f64>,
    pub moves_total: Option<f64>,
    /// Upper bounds of the histogram bucket holding the quantile.
    pub commit_p50_ms: Option<f64>,
    pub commit_p99_ms: Option<f64>,
    /// The server's own move handling time this run (`arena_move_handle_us`, upper bound of the
    /// bucket): without the network and without the bot. Compare with `play.move_rtt`.
    pub move_handle_p50_ms: Option<f64>,
    pub move_handle_p99_ms: Option<f64>,
    pub samples: Vec<Sample>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct SocketStats {
    pub peak_open: i64,
    pub connects: u64,
    pub connect_failures: u64,
    pub login_rejects: u64,
    pub reconnects: u64,
    pub closes: BTreeMap<String, u64>,
    pub connect_ms: Percentiles,
    pub handshakes_per_s: f64,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct PlayStats {
    pub games_created: u64,
    pub games_ended_seen: u64,
    pub moves_sent: u64,
    pub moves_acked: u64,
    pub moves_per_s: f64,
    pub move_rtt: Percentiles,
    pub server_errs: BTreeMap<String, u64>,
    pub parse_errors: u64,
    pub mirror_errors: u64,
    /// `rating` frames the players received (D-57).
    #[serde(default)]
    pub rating_frames: u64,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct IdleStats {
    pub sockets: u64,
    pub connected: u64,
    pub ramp_s: f64,
    pub rss_per_socket_kb: Option<f64>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct CrashStats {
    pub kill_unix_ms: u64,
    pub sockets_open_at_kill: u64,
    pub restart_to_ready_ms: u64,
    pub reconnected: u64,
    pub reconnect_ms: Percentiles,
    pub live_at_kill_outcomes: BTreeMap<String, u64>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct SlowStats {
    pub stalled: u64,
    pub closed_4408: u64,
    pub closed_other: u64,
    pub not_closed: u64,
    pub healthy_closed_4408: u64,
    /// The stalled sockets that send nothing at all: only the idle sweep can close them.
    pub silent_stalled: u64,
    pub silent_closed_4408: u64,
    pub silent_closed_other: u64,
    pub silent_not_closed: u64,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct StormStats {
    pub sockets: u64,
    pub window_s: f64,
    pub reconnected: u64,
    pub reconnect_ms: Percentiles,
    pub connect_failures: u64,
    pub login_rejects: u64,
}

/// The audience scenario (S8): guests on `/watch` and the public HTTP API beside the players.
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct AudienceStats {
    /// Bot and server on one host: the config was raised for one address (`guest_per_ip`,
    /// the `[pub]` per-network rate, `max_guests_per_game`) and the fan-out times compare the
    /// server's `ts` with this host's clock.
    pub loopback: bool,
    pub hot_guests: u64,
    pub spread_guests: u64,
    pub hot_games: u64,
    pub guests_peak: i64,
    pub guest_connects: u64,
    pub guest_connect_failures: u64,
    /// Reading guests refused (`503` or `4503`) outside the cap probe.
    pub guest_refused: u64,
    pub frames: u64,
    pub parse_errors: u64,
    pub violations: u64,
    pub violation_examples: Vec<String>,
    pub fanout_hot: Percentiles,
    pub fanout_all: Percentiles,
    pub closes: BTreeMap<String, u64>,
    pub closed_4408: u64,
    pub errs: BTreeMap<String, u64>,
    pub storm: JoinStorm,
    pub cap: CapProbe,
    pub public: PubProbe,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct JoinStorm {
    pub guests: u64,
    pub window_s: f64,
    pub got_full: u64,
    /// From the start of the connect to the first `full`.
    pub full_ms: Percentiles,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct CapProbe {
    pub cap: u64,
    /// Guest sockets open on the server before the probe (`arena_conn_guest_sockets`).
    pub open_before: u64,
    pub tried: u64,
    pub accepted: u64,
    pub refused: u64,
    pub failed: u64,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct PubProbe {
    pub rate_per_s: u32,
    pub seconds: f64,
    /// The server's per-network rate: 429s are expected when the probe goes beyond it.
    pub net_rate_per_s: u32,
    pub requests: u64,
    pub statuses: BTreeMap<String, u64>,
    pub latency: Percentiles,
    pub games_probed: u64,
    pub store_reads: u64,
    /// What the refreshes and the first miss of each probed game may read in the window.
    pub store_reads_allowed: u64,
    pub store_reads_per_s: f64,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct Host {
    pub os: String,
    pub arch: String,
    pub cpus: usize,
}

/// The server of an attached run (no secret: names and whether the certificate was checked).
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct AttachInfo {
    pub host: String,
    pub port: u16,
    /// `false` with `--insecure-skip-verify`.
    pub tls_verified: bool,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct RunReport {
    pub scenario: String,
    pub command: String,
    pub seed: u64,
    pub started_unix_ms: u64,
    pub wall_s: f64,
    pub host: Host,
    /// `Some` when the bot drove a server it did not start.
    #[serde(default)]
    pub attach: Option<AttachInfo>,
    /// The bot host: its CPU, event-loop lag and the wire round trip.
    #[serde(default)]
    pub client: ClientStats,
    pub sockets: SocketStats,
    pub play: PlayStats,
    pub server: ServerStats,
    pub idle: Option<IdleStats>,
    pub crash: Option<CrashStats>,
    pub slow: Option<SlowStats>,
    pub storm: Option<StormStats>,
    #[serde(default)]
    pub audience: Option<AudienceStats>,
    /// Scenario level failures (not verifier violations): sockets that did not connect, slow
    /// readers that were never closed, clients that never came back.
    pub failures: Vec<String>,
    pub verify: VerifyReport,
    /// The run only played and wrote its ledger; `arena-bot verify` checks it afterwards.
    #[serde(default)]
    pub verify_deferred: bool,
    pub ok: bool,
}

fn opt<T: std::fmt::Display>(value: Option<T>, unit: &str) -> String {
    value.map_or_else(|| "n/a".to_owned(), |v| format!("{v}{unit}"))
}

impl RunReport {
    /// A short text summary; violations are listed in full (up to 30).
    pub fn text(&self) -> String {
        let mut out = String::new();
        let line = |out: &mut String, s: String| {
            out.push_str(&s);
            out.push('\n');
        };
        line(
            &mut out,
            format!(
                "{} {}: {:.0} s, {} cpus {}",
                self.scenario,
                if self.ok { "PASS" } else { "FAIL" },
                self.wall_s,
                self.host.cpus,
                self.host.os
            ),
        );
        if let Some(a) = &self.attach {
            line(
                &mut out,
                format!(
                    "attached to {}:{} (certificate {})",
                    a.host,
                    a.port,
                    if a.tls_verified {
                        "checked"
                    } else {
                        "NOT CHECKED"
                    }
                ),
            );
        }
        line(
            &mut out,
            format!(
                "sockets: peak {}, connects {}, failures {}, reconnects {}, handshakes/s {:.0}, connect p99 {:.1} ms",
                self.sockets.peak_open,
                self.sockets.connects,
                self.sockets.connect_failures,
                self.sockets.reconnects,
                self.sockets.handshakes_per_s,
                self.sockets.connect_ms.p99_ms
            ),
        );
        if self.play.games_created > 0 {
            line(
                &mut out,
                format!(
                    "games: {} created, {}; moves {} sent, {} acked, {:.0}/s",
                    self.play.games_created,
                    if self.verify_deferred {
                        "archive not checked yet".to_owned()
                    } else {
                        format!(
                            "{} archived ({:?})",
                            self.verify.archived, self.verify.by_status
                        )
                    },
                    self.play.moves_sent,
                    self.play.moves_acked,
                    self.play.moves_per_s
                ),
            );
            let r = &self.play.move_rtt;
            line(
                &mut out,
                format!(
                    "move round trip ms: p50 {:.1} p95 {:.1} p99 {:.1} max {:.1} ({} samples)",
                    r.p50_ms, r.p95_ms, r.p99_ms, r.max_ms, r.count
                ),
            );
        }
        let c = &self.client;
        line(
            &mut out,
            format!(
                "bot host: {} cpus, cpu {} ({} cores avg, {} of all), event-loop lag p99 {:.1} ms, ws ping rtt p50 {:.1} p99 {:.1} ms ({} pings)",
                c.cpus,
                opt(c.cpu_seconds.map(|v| format!("{v:.1} s")), ""),
                opt(c.cpu_cores_avg.map(|v| format!("{v:.2}")), ""),
                opt(c.cpu_fraction.map(|v| format!("{:.0} %", v * 100.0)), ""),
                c.loop_lag.p99_ms,
                c.rtt.p50_ms,
                c.rtt.p99_ms,
                c.rtt.count
            ),
        );
        if c.bot_cpu_saturated {
            line(
                &mut out,
                "WARNING: bot_cpu_saturated: the bot host was the bottleneck (cpu above 85 % or event-loop lag p99 above 50 ms); the latencies above say nothing about the server".to_owned(),
            );
        }
        let s = &self.server;
        line(
            &mut out,
            format!(
                "server: rss {} -> peak {} -> {}, cpu {}, wal peak {}, journal_age max {}, commit p50 {} p99 {}, move handling p50 {} p99 {}",
                opt(s.rss_start_kb, " KB"),
                opt(s.rss_peak_kb, " KB"),
                opt(s.rss_end_kb, " KB"),
                opt(s.cpu_seconds.map(|c| format!("{c:.1} s")), ""),
                opt(s.wal_peak_bytes, " B"),
                opt(s.journal_age_max_ms, " ms"),
                opt(s.commit_p50_ms, " ms"),
                opt(s.commit_p99_ms, " ms"),
                opt(s.move_handle_p50_ms, " ms"),
                opt(s.move_handle_p99_ms, " ms"),
            ),
        );
        if let Some(idle) = &self.idle {
            line(
                &mut out,
                format!(
                    "idle: {}/{} sockets in {:.1} s, server rss per socket {}",
                    idle.connected,
                    idle.sockets,
                    idle.ramp_s,
                    opt(idle.rss_per_socket_kb.map(|k| format!("{k:.1}")), " KB")
                ),
            );
        }
        if let Some(c) = &self.crash {
            line(
                &mut out,
                format!(
                    "crash: ready {} ms after the kill, {} of {} sockets back (p99 {:.0} ms), live at kill ended as {:?}",
                    c.restart_to_ready_ms,
                    c.reconnected,
                    c.sockets_open_at_kill,
                    c.reconnect_ms.p99_ms,
                    c.live_at_kill_outcomes
                ),
            );
        }
        if let Some(c) = &self.slow {
            line(
                &mut out,
                format!(
                    "slow: {} stalled, {} closed 4408, {} closed otherwise, {} never closed, {} healthy sockets closed 4408; silent ones: {} stalled, {} closed 4408, {} never closed",
                    c.stalled,
                    c.closed_4408,
                    c.closed_other,
                    c.not_closed,
                    c.healthy_closed_4408,
                    c.silent_stalled,
                    c.silent_closed_4408,
                    c.silent_not_closed
                ),
            );
        }
        if let Some(c) = &self.storm {
            line(
                &mut out,
                format!(
                    "storm: {} of {} sockets back within {:.0} s window (p50 {:.0} p95 {:.0} max {:.0} ms), {} connect failures, {} login rejects",
                    c.reconnected,
                    c.sockets,
                    c.window_s,
                    c.reconnect_ms.p50_ms,
                    c.reconnect_ms.p95_ms,
                    c.reconnect_ms.max_ms,
                    c.connect_failures,
                    c.login_rejects
                ),
            );
        }
        if let Some(a) = &self.audience {
            line(
                &mut out,
                format!(
                    "audience{}: {} hot + {} spread guests (peak {}), {} hot games, {} frames, {} v violations, {} closed 4408, {} refused",
                    if a.loopback { " (loopback run)" } else { "" },
                    a.hot_guests,
                    a.spread_guests,
                    a.guests_peak,
                    a.hot_games,
                    a.frames,
                    a.violations,
                    a.closed_4408,
                    a.guest_refused
                ),
            );
            line(
                &mut out,
                format!(
                    "fan-out: hot p50 {:.1} p99 {:.1} ms, all p50 {:.1} p99 {:.1} ms; join storm {}/{} full in {:.0} s, p99 {:.0} ms",
                    a.fanout_hot.p50_ms,
                    a.fanout_hot.p99_ms,
                    a.fanout_all.p50_ms,
                    a.fanout_all.p99_ms,
                    a.storm.got_full,
                    a.storm.guests,
                    a.storm.window_s,
                    a.storm.full_ms.p99_ms
                ),
            );
            line(
                &mut out,
                format!(
                    "cap probe: cap {}, {} open before, {} tried, {} accepted, {} refused, {} failed; /pub: {} req at {}/s over {:.0} s, statuses {:?}, p99 {:.1} ms, store reads {} (allowed {}, {:.2}/s)",
                    a.cap.cap,
                    a.cap.open_before,
                    a.cap.tried,
                    a.cap.accepted,
                    a.cap.refused,
                    a.cap.failed,
                    a.public.requests,
                    a.public.rate_per_s,
                    a.public.seconds,
                    a.public.statuses,
                    a.public.latency.p99_ms,
                    a.public.store_reads,
                    a.public.store_reads_allowed,
                    a.public.store_reads_per_s
                ),
            );
            for example in &a.violation_examples {
                line(&mut out, format!("  {example}"));
            }
        }
        for failure in &self.failures {
            line(&mut out, format!("FAILURE: {failure}"));
        }
        if self.verify_deferred {
            line(
                &mut out,
                "verify: DEFERRED (run `arena-bot verify` on the ledger)".to_owned(),
            );
            return out;
        }
        let v = &self.verify;
        line(
            &mut out,
            format!(
                "verify: {} games checked, {} violations {:?}",
                v.games_checked, v.violation_total, v.by_kind
            ),
        );
        for violation in v.violations.iter().take(30) {
            line(&mut out, format!("  {violation}"));
        }
        out
    }
}

/// Keeps at most `max` evenly spread samples.
pub fn decimate(samples: Vec<Sample>, max: usize) -> Vec<Sample> {
    if samples.len() <= max || max == 0 {
        return samples;
    }
    let stride = samples.len() as f64 / max as f64;
    (0..max)
        .map(|i| samples[(i as f64 * stride) as usize].clone())
        .collect()
}
