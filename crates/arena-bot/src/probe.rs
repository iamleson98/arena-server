//! Measurement hygiene: what the bot host itself contributes to the numbers. The move round
//! trip the clients measure includes the network; the WebSocket ping/pong median says how much
//! of it is the wire, and the bot's own CPU use and event-loop lag say whether the bot, not the
//! server, was the bottleneck.

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering::Relaxed};
use std::time::{Duration, Instant};

use futures_util::{SinkExt, StreamExt};
use serde::{Deserialize, Serialize};
use tokio::time::{sleep, timeout};
use tokio_tungstenite::tungstenite::Message;

use crate::harness::proc;
use crate::hist::{Hist, Percentiles};
use crate::net::{self, Target};

/// The event loop is checked this often.
const LAG_TICK: Duration = Duration::from_millis(10);
/// A bot whose tasks wait this long (p99) for the runtime is the bottleneck, not the server.
pub const LAG_HIGH_P99_MS: f64 = 50.0;
/// The bot used more than this share of all its cores on average.
pub const CPU_HIGH_FRACTION: f64 = 0.85;
const PING_EVERY: Duration = Duration::from_millis(500);
const PONG_TIMEOUT: Duration = Duration::from_secs(5);

/// What the bot host contributed; part of the JSON report.
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct ClientStats {
    pub cpus: usize,
    /// CPU time of the bot process during the run (`None` off Linux).
    pub cpu_seconds: Option<f64>,
    /// `cpu_seconds` over the wall time: how many cores the bot kept busy on average.
    pub cpu_cores_avg: Option<f64>,
    /// `cpu_cores_avg` over `cpus`.
    pub cpu_fraction: Option<f64>,
    /// How much later than asked a 10 ms timer fired.
    pub loop_lag: Percentiles,
    /// WebSocket ping to pong on a dedicated idle socket: the wire plus the server's read loop.
    pub rtt: Percentiles,
    /// The bot, not the server, probably limited the run: its CPU averaged above 85 % of its
    /// cores or the p99 event-loop lag above 50 ms. Do not read capacity from such a run.
    pub bot_cpu_saturated: bool,
}

pub fn saturated(cpu_fraction: Option<f64>, lag_p99_ms: f64) -> bool {
    cpu_fraction.is_some_and(|f| f > CPU_HIGH_FRACTION) || lag_p99_ms > LAG_HIGH_P99_MS
}

/// Samples of the bot host, taken while a run lasts.
pub struct ClientProbe {
    rtt: Arc<Hist>,
    lag: Arc<Hist>,
    stop: Arc<AtomicBool>,
    cpu_start: Option<u64>,
    started: Instant,
    tasks: Vec<tokio::task::JoinHandle<()>>,
}

impl ClientProbe {
    /// Starts the lag sampler and the ping/pong prober (a socket of user `probe_user`).
    pub fn start(target: Target, probe_user: u64) -> Self {
        let rtt = Arc::new(Hist::new());
        let lag = Arc::new(Hist::new());
        let stop = Arc::new(AtomicBool::new(false));
        let tasks = vec![
            tokio::spawn(lag_loop(Arc::clone(&lag), Arc::clone(&stop))),
            tokio::spawn(rtt_loop(
                target,
                probe_user,
                Arc::clone(&rtt),
                Arc::clone(&stop),
            )),
        ];
        Self {
            rtt,
            lag,
            stop,
            cpu_start: proc::cpu_ticks(std::process::id()),
            started: Instant::now(),
            tasks,
        }
    }

    pub async fn finish(self) -> ClientStats {
        self.stop.store(true, Relaxed);
        for task in &self.tasks {
            task.abort();
        }
        let wall = self.started.elapsed().as_secs_f64().max(0.001);
        let cpus = std::thread::available_parallelism().map_or(1, std::num::NonZero::get);
        let cpu_seconds = self
            .cpu_start
            .zip(proc::cpu_ticks(std::process::id()))
            .map(|(a, b)| b.saturating_sub(a) as f64 / 100.0);
        let cpu_cores_avg = cpu_seconds.map(|s| s / wall);
        let cpu_fraction = cpu_cores_avg.map(|c| c / cpus as f64);
        let loop_lag = self.lag.summary();
        ClientStats {
            cpus,
            cpu_seconds,
            cpu_cores_avg,
            cpu_fraction,
            bot_cpu_saturated: saturated(cpu_fraction, loop_lag.p99_ms),
            loop_lag,
            rtt: self.rtt.summary(),
        }
    }
}

async fn lag_loop(lag: Arc<Hist>, stop: Arc<AtomicBool>) {
    while !stop.load(Relaxed) {
        let before = Instant::now();
        sleep(LAG_TICK).await;
        lag.record(before.elapsed().saturating_sub(LAG_TICK));
    }
}

/// One idle, signed-in socket that pings twice a second and times the pongs.
async fn rtt_loop(target: Target, user: u64, rtt: Arc<Hist>, stop: Arc<AtomicBool>) {
    let mut seq: u64 = 0;
    while !stop.load(Relaxed) {
        let Ok(mut ws) = net::open(&target, None).await else {
            sleep(Duration::from_secs(1)).await;
            continue;
        };
        if net::login(&mut ws, target.auth_ticket(user)).await.is_err() {
            sleep(Duration::from_secs(1)).await;
            continue;
        }
        while !stop.load(Relaxed) {
            seq += 1;
            let payload = seq.to_be_bytes().to_vec();
            let sent = Instant::now();
            if ws
                .send(Message::Ping(payload.clone().into()))
                .await
                .is_err()
            {
                break;
            }
            let wait = async {
                loop {
                    match ws.next().await {
                        Some(Ok(Message::Pong(got))) if got.as_ref() == payload.as_slice() => {
                            return true;
                        }
                        Some(Ok(Message::Close(_)) | Err(_)) | None => return false,
                        Some(Ok(_)) => {}
                    }
                }
            };
            match timeout(PONG_TIMEOUT, wait).await {
                Ok(true) => rtt.record(sent.elapsed()),
                _ => break,
            }
            sleep(PING_EVERY).await;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_busy_or_lagging_bot_is_flagged() {
        assert!(!saturated(Some(0.5), 3.0));
        assert!(!saturated(None, 3.0));
        assert!(saturated(Some(0.9), 3.0));
        assert!(saturated(Some(0.1), 80.0));
        assert!(saturated(None, 51.0));
        assert!(!saturated(Some(0.85), 50.0));
    }

    #[tokio::test]
    async fn lag_is_measured_against_a_free_event_loop() {
        let lag = Arc::new(Hist::new());
        let stop = Arc::new(AtomicBool::new(false));
        let task = tokio::spawn(lag_loop(Arc::clone(&lag), Arc::clone(&stop)));
        sleep(Duration::from_millis(200)).await;
        stop.store(true, Relaxed);
        task.await.unwrap();
        let summary = lag.summary();
        assert!(summary.count >= 5);
        assert!(summary.p50_ms < LAG_HIGH_P99_MS, "{summary:?}");
    }
}
