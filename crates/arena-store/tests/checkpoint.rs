//! The WAL stays bounded with the checkpointer (D-19) and grows without it.

mod common;

use std::time::Duration;

use arena_core::codec::JournalRec;
use arena_store::{CheckpointConfig, Store, StoreConfig, Writer};
use common::{close, config, mv, probe};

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
        truncate_busy_timeout: Duration::from_millis(20),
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
    // The bound is relative to the same workload without a checkpointer on this machine, so it
    // does not depend on how fast the disk and CPU are (a fixed byte bound failed on a faster
    // Linux runner, where the writer outruns the 100 ms checkpoint cadence).
    let unbounded = unbounded_wal_len().await;
    eprintln!(
        "same workload without a checkpointer: WAL {} KiB",
        unbounded / 1024
    );
    assert!(
        stats.peak_wal_bytes() < unbounded / 2,
        "WAL peaked at {} bytes against {unbounded} without a checkpointer",
        stats.peak_wal_bytes()
    );
}

/// WAL size after the same workload with no checkpointer running.
async fn unbounded_wal_len() -> u64 {
    let dir = tempfile::tempdir().unwrap();
    let cfg = small_limit(config(dir.path()));
    let mut writer = Writer::open(&cfg).await.unwrap();
    for n in 0..BATCHES {
        writer.write_batch(&batch(n), &[]).await.unwrap();
    }
    wal_len(&cfg)
}

#[tokio::test]
async fn without_the_checkpointer_the_wal_grows_past_that_bound() {
    let len = unbounded_wal_len().await;
    eprintln!("no checkpointer: WAL {} KiB", len / 1024);
    assert!(
        len > 4 * LIMIT,
        "WAL only {len} bytes: the bound above proves nothing"
    );
}

#[tokio::test]
async fn a_long_reader_does_not_stall_the_writer() {
    let dir = tempfile::tempdir().unwrap();
    let mut cfg = config(dir.path());
    cfg.checkpoint = CheckpointConfig {
        truncate_above_bytes: 64 * 1024,
        ..CheckpointConfig::default()
    };
    let store = Store::open(&cfg).await.unwrap();
    let mut writer = store.writer;
    writer.write_batch(&batch(0), &[]).await.unwrap();

    // A reader that sits on an old WAL snapshot for the whole run: every TRUNCATE finds it.
    let mut reader = probe(&cfg).await;
    sqlx::query("BEGIN").execute(&mut reader).await.unwrap();
    sqlx::query("SELECT COUNT(*) FROM journal_0")
        .fetch_one(&mut reader)
        .await
        .unwrap();

    let handle = store.checkpointer.spawn();
    let stats = handle.stats().clone();
    let started = std::time::Instant::now();
    let mut worst = Duration::ZERO;
    let mut n = 1;
    while started.elapsed() < Duration::from_millis(1500) {
        let info = writer.write_batch(&batch(n), &[]).await.unwrap();
        worst = worst.max(info.latency);
        n += 1;
        tokio::time::sleep(Duration::from_millis(3)).await;
    }
    handle.shutdown().await;
    sqlx::query("ROLLBACK").execute(&mut reader).await.unwrap();
    close(reader).await;

    eprintln!(
        "{n} batches, worst commit {worst:?}, truncate busy {}",
        stats.busy()
    );
    assert!(stats.busy() > 0, "a TRUNCATE must have hit the reader");
    assert!(
        worst < Duration::from_millis(300),
        "writer stalled {worst:?}"
    );
}

#[tokio::test]
async fn a_pause_holds_truncate_back_until_the_guard_drops() {
    let dir = tempfile::tempdir().unwrap();
    let cfg = small_limit(config(dir.path()));
    let mut store = Store::open(&cfg).await.unwrap();
    for n in 0..BATCHES / 3 {
        store.writer.write_batch(&batch(n), &[]).await.unwrap();
    }
    assert!(wal_len(&cfg) > LIMIT);

    let pause = store.checkpointer.pause_truncate();
    let second = store.checkpointer.pause_truncate();
    assert_eq!(store.checkpointer.tick(false).await.unwrap(), None);
    assert_eq!(
        store.checkpointer.tick(true).await.unwrap(),
        Some(arena_store::CheckpointKind::Passive)
    );
    drop(pause);
    assert_eq!(
        store.checkpointer.tick(false).await.unwrap(),
        None,
        "one guard left"
    );
    drop(second);
    assert_eq!(
        store.checkpointer.tick(false).await.unwrap(),
        Some(arena_store::CheckpointKind::Truncate)
    );
    let stats = store.checkpointer.stats();
    assert_eq!((stats.deferred(), stats.truncate()), (3, 1));
}
