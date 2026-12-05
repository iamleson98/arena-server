//! Operational guarantees: one instance per database, private files, online backup.

mod common;

use std::{os::unix::fs::PermissionsExt, time::Duration};

use arena_core::codec::Outcome;
use arena_store::{Store, StoreError};
use common::{close, config, count, create, ended, moves};
use sqlx::{ConnectOptions, sqlite::SqliteConnectOptions};

fn mode(path: &std::path::Path) -> u32 {
    std::fs::metadata(path).unwrap().permissions().mode() & 0o777
}

#[tokio::test]
async fn a_second_open_of_the_same_database_is_refused_until_the_first_is_dropped() {
    let dir = tempfile::tempdir().unwrap();
    let cfg = config(dir.path());
    let store = Store::open(&cfg).await.unwrap();
    match Store::open(&cfg).await {
        Err(StoreError::Locked) => {}
        other => panic!("expected Locked, got {:?}", other.err()),
    }
    match arena_store::Writer::open(&cfg).await {
        Err(StoreError::Locked) => {}
        other => panic!("expected Locked, got {:?}", other.err()),
    }
    // The lock follows the writer, not the Store value: move the parts out like the driver does.
    let writer = store.writer;
    drop((store.reader, store.checkpointer));
    assert!(matches!(
        Store::open(&cfg).await.err(),
        Some(StoreError::Locked)
    ));
    drop(writer);
    Store::open(&cfg)
        .await
        .expect("free after the writer dropped");
}

#[tokio::test]
async fn files_and_directories_are_private_whatever_the_umask() {
    let dir = tempfile::tempdir().unwrap();
    let mut cfg = config(dir.path());
    let data = dir.path().join("data").join("arena");
    cfg.path = data.join("arena.db");
    let mut store = Store::open(&cfg).await.unwrap();
    store
        .writer
        .write_batch(&[create(1, 1, 2)], &[])
        .await
        .unwrap();

    assert_eq!(mode(&data), 0o700);
    assert_eq!(mode(data.parent().unwrap()), 0o700);
    assert_eq!(mode(&cfg.path), 0o600);
    assert_eq!(mode(&data.join("arena.db.lock")), 0o600);
    assert_eq!(mode(&data.join("arena.db-wal")), 0o600);
    assert_eq!(mode(&data.join("arena.db-shm")), 0o600);

    let backup = data.join("backup.db");
    store.backup_to(&backup).await.unwrap();
    assert_eq!(mode(&backup), 0o600);
}

#[tokio::test]
async fn backup_is_consistent_and_does_not_stop_the_writer() {
    let dir = tempfile::tempdir().unwrap();
    let cfg = config(dir.path());
    let mut store = Store::open(&cfg).await.unwrap();
    let end_ms = 1_800_000_000_000;
    for id in 1..=20u64 {
        let mut records = vec![create(id, 1, 2)];
        records.extend(moves(id, 1, 4));
        let game = ended(id, 1, 2, Outcome::Draw, end_ms + id);
        store.writer.write_batch(&records, &[game]).await.unwrap();
    }

    let backup = dir.path().join("backup.db");
    let writing = async {
        // Keep committing while the backup runs; each commit must stay fast.
        let mut worst = Duration::ZERO;
        for id in 21..=60u64 {
            let game = ended(id, 3, 4, Outcome::White, end_ms + id);
            let info = store.writer.write_batch(&[], &[game]).await.unwrap();
            worst = worst.max(info.latency);
            tokio::task::yield_now().await;
        }
        worst
    };
    let pause = store.checkpointer.pause_truncate();
    let (backed_up, worst) = tokio::join!(store.reader.backup_to(&backup, &pause), writing);
    backed_up.unwrap();
    drop(pause);
    assert!(
        worst < Duration::from_millis(300),
        "writer stalled {worst:?}"
    );

    let mut copy = SqliteConnectOptions::new()
        .filename(&backup)
        .read_only(true)
        .connect()
        .await
        .unwrap();
    let check: String = sqlx::query_scalar("PRAGMA integrity_check")
        .fetch_one(&mut copy)
        .await
        .unwrap();
    assert_eq!(check, "ok");
    // Everything committed before the call is in the copy; nothing is half-written.
    let games = count(&mut copy, "SELECT COUNT(*) FROM game").await;
    assert!((20..=60).contains(&games), "{games} games");
    assert_eq!(
        count(&mut copy, "SELECT COUNT(*) FROM game WHERE id <= 20").await,
        20
    );
    assert_eq!(
        count(&mut copy, "SELECT COUNT(*) FROM user_game").await,
        games * 2
    );
    assert_eq!(
        count(&mut copy, "SELECT MAX(feed_seq) FROM game").await,
        games
    );
    close(copy).await;

    // The destination must be new: an existing file is never overwritten.
    assert!(store.backup_to(&backup).await.is_err());
    assert!(backup.exists(), "the existing file is left alone");
    // An unwritable destination is an error too.
    let missing = dir.path().join("no-such-dir").join("x.db");
    assert!(store.backup_to(&missing).await.is_err());
}
