//! Prometheus text exposition of every counter the server keeps. Pure string building; the
//! admin listener serves it on `/metrics` (loopback only, `docs/RUNBOOK.md`). No address, user,
//! ticket or game id is ever a label.

use std::fmt::Write as _;
use std::sync::Arc;

use crate::archive_answer::ArchiveAnswer;
use crate::conn::ConnCtx;
use crate::lobby::LobbyStats;
use crate::public::PubMetrics;
use crate::shard::{MOVE_BOUNDS_US, Metrics as ShardMetrics, MoveLatencyTotals, Shared};
use crate::store_metrics::StoreMetrics;

type Label = Option<(&'static str, &'static str)>;

/// Appends series; a `# TYPE` line precedes the first series of every name that is a plain
/// counter (`_total`) or gauge (histogram parts get none).
struct Out {
    text: String,
    last: &'static str,
}

/// Upper bounds of the move handling histogram as `le` label values (microseconds).
const MOVE_LABELS: [&str; MOVE_BOUNDS_US.len() + 1] = [
    "50", "100", "250", "500", "1000", "2500", "5000", "10000", "25000", "100000", "1000000",
    "+Inf",
];

impl Out {
    fn type_line(&mut self, name: &'static str) {
        if name != self.last {
            self.last = name;
            let histogram_part = ["_bucket", "_count"].iter().any(|s| name.ends_with(s));
            if !histogram_part {
                let kind = if name.ends_with("_total") {
                    "counter"
                } else {
                    "gauge"
                };
                let _ = writeln!(self.text, "# TYPE {name} {kind}");
            }
        }
    }

    /// A counter of seconds kept as 1/100 s ticks, written with two decimals.
    fn centiseconds(&mut self, name: &'static str, ticks: u64) {
        self.type_line(name);
        let _ = writeln!(self.text, "{name} {}.{:02}", ticks / 100, ticks % 100);
    }

    fn move_latency(&mut self, totals: &MoveLatencyTotals) {
        let mut cumulative = 0;
        for (count, label) in totals.buckets.iter().zip(MOVE_LABELS) {
            cumulative += count;
            self.series(
                "arena_move_handle_us_bucket",
                Some(("le", label)),
                cumulative,
            );
        }
        self.series("arena_move_handle_us_count", None, totals.count);
        self.series("arena_move_handle_us_total", None, totals.sum_us);
    }

    fn series(&mut self, name: &'static str, label: Label, value: u64) {
        self.type_line(name);
        let _ = match label {
            Some((key, val)) => writeln!(self.text, "{name}{{{key}=\"{val}\"}} {value}"),
            None => writeln!(self.text, "{name} {value}"),
        };
    }
}

/// The whole exposition: socket layer, game shards (summed), admission state, the lobby, the
/// public API and, when there is a store, the archive answer task, the driver and checkpoint
/// series.
pub fn render(
    ctx: &ConnCtx,
    shards: &[Arc<Shared>],
    store: Option<&StoreMetrics>,
    lobby: Option<&LobbyStats>,
    archive: Option<&ArchiveAnswer>,
    public: Option<&PubMetrics>,
) -> String {
    let mut out = Out {
        text: String::with_capacity(8 * 1024),
        last: "",
    };
    ctx.metrics.visit(|n, l, v| out.series(n, l, v));
    let mut sum = ShardMetrics::default();
    for shard in shards {
        sum.add(&shard.metrics());
    }
    let games: [(&'static str, u64); 15] = [
        ("arena_game_moves_total", sum.moves),
        ("arena_game_created_total", sum.games_created),
        ("arena_game_recovered_total", sum.games_recovered),
        ("arena_game_ended_total", sum.games_ended),
        ("arena_game_flags_total", sum.flags),
        ("arena_game_resyncs_total", sum.resyncs),
        ("arena_game_err_frames_total", sum.err_frames),
        ("arena_game_stale_handles_total", sum.stale_handles),
        ("arena_game_frames_total", sum.frames),
        ("arena_game_timers_fired_total", sum.timers_fired),
        ("arena_game_panics_total", sum.panics),
        ("arena_game_spectator_refused_total", sum.spectator_refused),
        ("arena_game_guests_refused_total", sum.guests_refused),
        (
            "arena_game_recover_aborted_total",
            sum.games_recover_aborted,
        ),
        (
            "arena_games_live",
            (sum.games_created + sum.games_recovered).saturating_sub(sum.games_ended),
        ),
    ];
    for (name, value) in games {
        out.series(name, None, value);
    }
    let mut latency = MoveLatencyTotals::default();
    for shard in shards {
        shard.move_latency.add_to(&mut latency);
    }
    out.move_latency(&latency);
    let a = &ctx.admission;
    out.series("arena_ready", None, u64::from(a.is_ready()));
    out.series("arena_draining", None, u64::from(a.is_draining()));
    out.series("arena_open_connections", None, a.open() as u64);
    out.series("arena_open_guests", None, a.guests() as u64);
    if let Some(lobby) = lobby {
        lobby.visit(|n, l, v| out.series(n, l, v));
    }
    if let Some(archive) = archive {
        archive.visit(|n, l, v| out.series(n, l, v));
    }
    if let Some(public) = public {
        public.visit(|n, l, v| out.series(n, l, v));
    }
    if let Some(store) = store {
        store.visit(|n, l, v| out.series(n, l, v));
    }
    if let Some(process) = ProcessStats::read() {
        out.series("process_resident_memory_bytes", None, process.rss_bytes);
        out.centiseconds("process_cpu_seconds_total", process.cpu_ticks);
    }
    out.text
}

/// Resident memory and CPU time of this process, read from `/proc/self` (Linux; `None` where
/// there is no `/proc`). The CPU time is user plus system in clock ticks of 1/100 s, the
/// `USER_HZ` of every mainstream Linux kernel.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct ProcessStats {
    rss_bytes: u64,
    cpu_ticks: u64,
}

impl ProcessStats {
    fn read() -> Option<Self> {
        let status = std::fs::read_to_string("/proc/self/status").ok()?;
        let stat = std::fs::read_to_string("/proc/self/stat").ok()?;
        Some(Self {
            rss_bytes: Self::rss_bytes_of(&status)?,
            cpu_ticks: Self::cpu_ticks_of(&stat)?,
        })
    }

    /// `VmRSS:   12345 kB` of `/proc/PID/status`.
    fn rss_bytes_of(status: &str) -> Option<u64> {
        let line = status.lines().find(|l| l.starts_with("VmRSS:"))?;
        let kb: u64 = line.split_whitespace().nth(1)?.parse().ok()?;
        kb.checked_mul(1024)
    }

    /// `utime + stime` of `/proc/PID/stat`; the command name in parentheses may hold spaces.
    fn cpu_ticks_of(stat: &str) -> Option<u64> {
        let fields: Vec<&str> = stat.rsplit_once(')')?.1.split_whitespace().collect();
        Some(fields.get(11)?.parse::<u64>().ok()? + fields.get(12)?.parse::<u64>().ok()?)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn process_files_are_parsed() {
        let status = "Name:\tarena\nVmPeak:\t  99 kB\nVmRSS:\t  2048 kB\nThreads:\t4\n";
        assert_eq!(ProcessStats::rss_bytes_of(status), Some(2_048 * 1024));
        assert_eq!(ProcessStats::rss_bytes_of("Name:\tx\n"), None);
        let stat = "123 (we ird) name) S 1 2 3 4 5 6 7 8 9 10 250 51 0 0 20 0 4 0";
        assert_eq!(ProcessStats::cpu_ticks_of(stat), Some(301));
        assert_eq!(ProcessStats::cpu_ticks_of("garbage"), None);
        let mut out = Out {
            text: String::new(),
            last: "",
        };
        out.series("process_resident_memory_bytes", None, 5);
        out.centiseconds("process_cpu_seconds_total", 301);
        assert_eq!(
            out.text,
            "# TYPE process_resident_memory_bytes gauge\nprocess_resident_memory_bytes 5\n\
             # TYPE process_cpu_seconds_total counter\nprocess_cpu_seconds_total 3.01\n"
        );
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn this_process_reports_memory_and_cpu_on_linux() {
        let now = ProcessStats::read().unwrap();
        assert!(now.rss_bytes > 0);
    }

    #[test]
    fn move_latency_is_a_cumulative_histogram_with_matching_labels() {
        assert_eq!(MOVE_LABELS.len(), MOVE_BOUNDS_US.len() + 1);
        for (label, bound) in MOVE_LABELS.iter().zip(MOVE_BOUNDS_US) {
            assert_eq!(label.parse::<u64>().unwrap(), bound);
        }
        let shared = Shared::new();
        shared
            .move_latency
            .record(std::time::Duration::from_micros(80), 3);
        shared
            .move_latency
            .record(std::time::Duration::from_micros(6_000), 1);
        shared
            .move_latency
            .record(std::time::Duration::from_secs(5), 1);
        shared
            .move_latency
            .record(std::time::Duration::from_secs(1), 0);
        let mut totals = MoveLatencyTotals::default();
        shared.move_latency.add_to(&mut totals);
        let mut out = Out {
            text: String::new(),
            last: "",
        };
        out.move_latency(&totals);
        let line = |needle: &str| {
            out.text
                .lines()
                .find(|l| l.starts_with(needle))
                .unwrap()
                .to_owned()
        };
        assert_eq!(
            line("arena_move_handle_us_bucket{le=\"50\"}"),
            "arena_move_handle_us_bucket{le=\"50\"} 0"
        );
        assert!(line("arena_move_handle_us_bucket{le=\"100\"}").ends_with(" 3"));
        assert!(line("arena_move_handle_us_bucket{le=\"10000\"}").ends_with(" 4"));
        assert!(line("arena_move_handle_us_bucket{le=\"+Inf\"}").ends_with(" 5"));
        assert_eq!(
            line("arena_move_handle_us_count"),
            "arena_move_handle_us_count 5"
        );
        assert_eq!(
            line("arena_move_handle_us_total"),
            format!("arena_move_handle_us_total {}", 80 * 3 + 6_000 + 5_000_000)
        );
    }

    #[test]
    fn counters_and_gauges_are_typed_once_and_labels_are_quoted() {
        let mut out = Out {
            text: String::new(),
            last: "",
        };
        out.series("arena_x_total", Some(("reason", "a")), 1);
        out.series("arena_x_total", Some(("reason", "b")), 2);
        out.series("arena_y", None, 3);
        out.series("arena_h_bucket", Some(("le", "+Inf")), 4);
        assert_eq!(
            out.text,
            "# TYPE arena_x_total counter\narena_x_total{reason=\"a\"} 1\n\
             arena_x_total{reason=\"b\"} 2\n# TYPE arena_y gauge\narena_y 3\n\
             arena_h_bucket{le=\"+Inf\"} 4\n"
        );
    }
}
