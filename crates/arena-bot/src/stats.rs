//! Where the server's own numbers (resident memory, CPU time, WAL size) come from: `/proc` for
//! a child process this bot started, the output of an operator-supplied command for a server on
//! another machine (`--server-stats-cmd`, for example over `ssh`), and `/metrics` of the server
//! itself (`process_resident_memory_bytes`, `process_cpu_seconds_total`, `arena_wal_bytes`)
//! for whatever is still missing.

use std::path::PathBuf;
use std::process::Stdio;
use std::sync::Arc;
use std::sync::atomic::{AtomicU32, Ordering::Relaxed};
use std::time::{Duration, Instant};

use tokio::process::Command;
use tokio::sync::Mutex;
use tokio::time::timeout;

use crate::archive::Metrics;
use crate::harness::proc;

/// What one reading found; every field is `None` when no source had it.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct ProcStats {
    pub rss_kb: Option<u64>,
    /// User plus system CPU time in ticks of 1/100 s.
    pub cpu_ticks: Option<u64>,
    pub wal_bytes: Option<u64>,
}

impl ProcStats {
    fn or(self, other: ProcStats) -> ProcStats {
        ProcStats {
            rss_kb: self.rss_kb.or(other.rss_kb),
            cpu_ticks: self.cpu_ticks.or(other.cpu_ticks),
            wal_bytes: self.wal_bytes.or(other.wal_bytes),
        }
    }

    /// The server's own `/metrics` series.
    pub fn from_metrics(metrics: &Metrics) -> ProcStats {
        ProcStats {
            rss_kb: metrics
                .get("process_resident_memory_bytes")
                .map(|bytes| (bytes / 1024.0) as u64),
            cpu_ticks: metrics
                .get("process_cpu_seconds_total")
                .map(|seconds| (seconds * 100.0).round() as u64),
            wal_bytes: metrics.get("arena_wal_bytes").map(|bytes| bytes as u64),
        }
    }

    /// The output of a `--server-stats-cmd`: any of the `VmRSS:   N kB` line of
    /// `/proc/PID/status`, the one line of `/proc/PID/stat` and a `wal_bytes N` line. Lines
    /// that are none of these are ignored.
    pub fn parse_output(text: &str) -> ProcStats {
        let mut stats = ProcStats::default();
        for line in text.lines().map(str::trim) {
            if let Some(rest) = line.strip_prefix("VmRSS:") {
                stats.rss_kb = rest.split_whitespace().next().and_then(|n| n.parse().ok());
            } else if let Some(rest) = line.strip_prefix("wal_bytes") {
                stats.wal_bytes = rest.trim().parse().ok();
            } else if line.starts_with(|c: char| c.is_ascii_digit()) {
                stats.cpu_ticks = proc::cpu_ticks_of(line);
            }
        }
        stats
    }
}

/// Reads the server's numbers from the best source available.
pub struct ServerProbe {
    pid: Arc<AtomicU32>,
    db: Option<PathBuf>,
    cmd: Option<String>,
    cached: Mutex<Option<(Instant, ProcStats)>>,
}

/// A command is run at most this often: an `ssh` round trip per sample would be the load.
const CMD_EVERY: Duration = Duration::from_secs(5);
const CMD_TIMEOUT: Duration = Duration::from_secs(20);

impl ServerProbe {
    pub fn new(pid: Arc<AtomicU32>, db: Option<PathBuf>, cmd: Option<String>) -> Self {
        Self {
            pid,
            db,
            cmd,
            cached: Mutex::new(None),
        }
    }

    async fn run_cmd(&self) -> ProcStats {
        let Some(cmd) = &self.cmd else {
            return ProcStats::default();
        };
        let mut cached = self.cached.lock().await;
        if let Some((at, stats)) = *cached
            && at.elapsed() < CMD_EVERY
        {
            return stats;
        }
        let output = Command::new("sh")
            .arg("-c")
            .arg(cmd)
            .stdin(Stdio::null())
            .stderr(Stdio::null())
            .kill_on_drop(true)
            .output();
        let stats = match timeout(CMD_TIMEOUT, output).await {
            Ok(Ok(out)) if out.status.success() => {
                ProcStats::parse_output(&String::from_utf8_lossy(&out.stdout))
            }
            _ => ProcStats::default(),
        };
        *cached = Some((Instant::now(), stats));
        stats
    }

    /// A reading now: `/proc` of the child process first, then the command, then `metrics`.
    pub async fn read(&self, metrics: Option<&Metrics>) -> ProcStats {
        let pid = self.pid.load(Relaxed);
        let local = ProcStats {
            rss_kb: (pid != 0).then(|| proc::rss_kb(pid)).flatten(),
            cpu_ticks: (pid != 0).then(|| proc::cpu_ticks(pid)).flatten(),
            wal_bytes: self.db.as_deref().and_then(proc::wal_bytes),
        };
        let remote = if self.cmd.is_some() && pid == 0 {
            self.run_cmd().await
        } else {
            ProcStats::default()
        };
        let own = metrics.map(ProcStats::from_metrics).unwrap_or_default();
        local.or(remote).or(own)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn command_output_is_parsed_line_by_line() {
        let text = "Name:\tarena\nVmRSS:\t  20480 kB\n\
                    42 (are na) S 1 2 3 4 5 6 7 8 9 10 700 55 0 0 20 0 4 0\n\
                    wal_bytes 4096\nnoise\n";
        assert_eq!(
            ProcStats::parse_output(text),
            ProcStats {
                rss_kb: Some(20_480),
                cpu_ticks: Some(755),
                wal_bytes: Some(4_096)
            }
        );
        assert_eq!(ProcStats::parse_output("nothing\n"), ProcStats::default());
    }

    #[test]
    fn metrics_fill_what_is_missing() {
        let metrics = Metrics::parse(
            "process_resident_memory_bytes 2097152\nprocess_cpu_seconds_total 3.01\n\
             arena_wal_bytes 99\n",
        );
        let own = ProcStats::from_metrics(&metrics);
        assert_eq!(
            own,
            ProcStats {
                rss_kb: Some(2_048),
                cpu_ticks: Some(301),
                wal_bytes: Some(99)
            }
        );
        let partly = ProcStats {
            rss_kb: Some(7),
            ..ProcStats::default()
        };
        assert_eq!(partly.or(own).rss_kb, Some(7));
        assert_eq!(partly.or(own).cpu_ticks, Some(301));
    }

    #[tokio::test]
    async fn a_command_is_run_and_its_answer_is_cached() {
        let probe = ServerProbe::new(
            Arc::new(AtomicU32::new(0)),
            None,
            Some("echo 'VmRSS: 11 kB'; echo 'wal_bytes 5'".to_owned()),
        );
        let first = probe.read(None).await;
        assert_eq!(first.rss_kb, Some(11));
        assert_eq!(first.wal_bytes, Some(5));
        assert_eq!(probe.read(None).await, first);
    }
}
