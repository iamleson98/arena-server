use std::sync::Arc;
use std::sync::atomic::Ordering::Relaxed;
use std::time::Duration;

use bytes::Bytes;
use tokio::time::{self, MissedTickBehavior};

use crate::App;
use crate::registry::Delivery;

/// Synthetic game fan-out: every tick one pre-encoded frame is enqueued to the next `k` sockets
/// (rolling over the id space), the way a shard enqueues a move to its recipients. It starts
/// `fanout_delay_secs` after `fanout_after_sockets` sockets are open.
pub async fn fanout(app: Arc<App>) {
    let args = &app.args;
    while app.counters.open() < args.fanout_after_sockets.max(1) {
        time::sleep(Duration::from_millis(200)).await;
    }
    time::sleep(Duration::from_secs(args.fanout_delay_secs)).await;

    let frame = Bytes::from(vec![b'f'; args.fanout_bytes]);
    let mut ticker = time::interval(Duration::from_millis(args.fanout_interval_ms));
    ticker.set_missed_tick_behavior(MissedTickBehavior::Skip);
    let mut cursor = 0u64;
    loop {
        ticker.tick().await;
        let horizon = app.registry.id_horizon();
        let (mut sent, mut full) = (0u64, 0u64);
        for _ in 0..args.fanout_k.min(horizon as usize) {
            match app.registry.try_send(cursor, &frame) {
                Delivery::Sent => sent += 1,
                Delivery::Full => full += 1,
                Delivery::Missing => {}
            }
            cursor = (cursor + 1) % horizon;
        }
        app.counters.fanout_sent.fetch_add(sent, Relaxed);
        app.counters.fanout_full.fetch_add(full, Relaxed);
    }
}

/// One sweeper per registry shard, every `sweep_secs`; no per-socket timer exists.
pub async fn sweeper(app: Arc<App>, shard: usize) {
    let mut ticker = time::interval(Duration::from_secs(app.args.sweep_secs));
    ticker.set_missed_tick_behavior(MissedTickBehavior::Skip);
    loop {
        ticker.tick().await;
        let removed = app.registry.sweep(shard, app.args.idle_timeout_secs);
        if removed > 0 {
            app.counters.swept.fetch_add(removed as u64, Relaxed);
        }
    }
}
