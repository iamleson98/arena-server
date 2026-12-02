use std::sync::Arc;
use std::sync::atomic::Ordering::Relaxed;
use std::time::{Duration, Instant};

use cpu_time::ProcessTime;
use tikv_jemalloc_ctl::{epoch, stats};
use tokio::time;

use crate::App;

/// Prints one `key=value` line per interval on stdout; `scripts/bench.py` parses these.
/// `rss_kb` is the resident set of the process, `j_*` are jemalloc's own counters in bytes.
pub async fn run(app: Arc<App>) {
    let start = Instant::now();
    let mut ticker = time::interval(Duration::from_secs(app.args.stats_secs));
    loop {
        ticker.tick().await;
        epoch::advance().expect("advance jemalloc epoch");
        let c = &app.counters;
        let rss_kb = memory_stats::memory_stats().map_or(0, |m| m.physical_mem / 1024);
        let cpu_ms = ProcessTime::now().as_duration().as_millis();
        println!(
            "stats t={:.2} open={} accepted={} accept_errors={} tls_done={} tls_failed={} \
             http_failed={} upgraded={} closed={} frames_in={} frames_out={} delivered={} \
             fanout_sent={} fanout_full={} swept={} rss_kb={} cpu_ms={} j_allocated={} \
             j_active={} j_resident={} j_mapped={} j_retained={}",
            start.elapsed().as_secs_f64(),
            c.open(),
            c.accepted.load(Relaxed),
            c.accept_errors.load(Relaxed),
            c.tls_done.load(Relaxed),
            c.tls_failed.load(Relaxed),
            c.http_failed.load(Relaxed),
            c.upgraded.load(Relaxed),
            c.closed.load(Relaxed),
            c.frames_in.load(Relaxed),
            c.frames_out.load(Relaxed),
            c.delivered.load(Relaxed),
            c.fanout_sent.load(Relaxed),
            c.fanout_full.load(Relaxed),
            c.swept.load(Relaxed),
            rss_kb,
            cpu_ms,
            stats::allocated::read().unwrap_or(0),
            stats::active::read().unwrap_or(0),
            stats::resident::read().unwrap_or(0),
            stats::mapped::read().unwrap_or(0),
            stats::retained::read().unwrap_or(0),
        );
    }
}
