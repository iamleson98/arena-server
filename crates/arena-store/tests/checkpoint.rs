//! The WAL stays bounded with the checkpointer (D-19) and grows without it.

mod common;

use std::time::Duration;

use arena_core::codec::JournalRec;
use arena_store::{CheckpointConfig, Store, StoreConfig, Writer};
use common::{config, mv};

const BATCHES: u64 = 1500;
const PER_BATCH: u64 = 200;
const LIMIT: u64 = 1 << 20;

fn batch(n: u64) -> Vec<JournalRec> {
    (0..PER_BATCH)
        .map(|i| mv(n * PER_BATCH + i + 1, (i % 60) as u32 + 1, 0x1234))
        .collect()
}

fn small_limit(mut cfg: StoreConfig) -> StoreConfig {
    cfg.checkpoint = CheckpointConfig {
        sample_every: Duration::from_millis(10),
        passive_every: Duration::from_millis(100),
        truncate_above_bytes: LIMIT,
    };
    cfg
}

fn wal_len(cfg: &StoreConfig) -> u64 {
    let mut wal = cfg.path.clone().into_os_string();
    wal.push("-wal");
    std::fs::metadata(wal).map_or(0, |m| m.len())
}

#[tokio::test]
async fn the_wal_is_bounded_with_the_checkpointer() {
    let dir = tempfile::tempdir().unwrap();
    let cfg = small_limit(config(dir.path()));
    let store = Store::open(&cfg).await.unwrap();
    let mut writer = store.writer;
    let handle = store.checkpointer.spawn();
    let stats = handle.stats().clone();

    let mut written = 0;
    for n in 0..BATCHES {
        writer.write_batch(&batch(n), &[]).await.unwrap();
        written += PER_BATCH;
        if n % 50 == 0 {
            tokio::task::yield_now().await;
            tokio::time::sleep(Duration::from_millis(1)).await;
        }
    }
    tokio::time::sleep(Duration::from_millis(250)).await;
    handle.shutdown().await;

    eprintln!(
        "{written} rows: peak WAL {} KiB, passive {}, truncate {}, busy {}",
        stats.peak_wal_bytes() / 1024,
        stats.passive(),
        stats.truncate(),
        stats.busy()
    );
    assert!(stats.passive() > 0 && stats.truncate() > 0);
    assert_eq!(stats.failures(), 0);
    assert!(
        stats.peak_wal_bytes() < 4 * LIMIT,
        "WAL peaked at {} bytes",
        stats.peak_wal_bytes()
    );
}

#[tokio::test]
async fn without_the_checkpointer_the_wal_grows_past_that_bound() {
    let dir = tempfile::tempdir().unwrap();
    let cfg = small_limit(config(dir.path()));
    let mut writer = Writer::open(&cfg).await.unwrap();
    for n in 0..BATCHES {
        writer.write_batch(&batch(n), &[]).await.unwrap();
    }
    let len = wal_len(&cfg);
    eprintln!("no checkpointer: WAL {} KiB", len / 1024);
    assert!(
        len > 4 * LIMIT,
        "WAL only {len} bytes: the bound above proves nothing"
    );
}
