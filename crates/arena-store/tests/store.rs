//! Writer, archive, rating and reads against a real SQLite file.

mod common;

use arena_core::{codec::Outcome, glicko2::RATING_FLOOR};
use arena_store::{GameCursor, RatingOutcome, Store, StoreConfig, StoreError, Writer};
use common::{close, config, count, create, end_rec, ended, moves, probe};

async fn open() -> (tempfile::TempDir, StoreConfig, Store) {
    let dir = tempfile::tempdir().expect("tempdir");
    let cfg = config(dir.path());
    let store = Store::open(&cfg).await.expect("open store");
    (dir, cfg, store)
}

#[tokio::test]
async fn open_applies_schema_and_pragmas() {
    let (_dir, cfg, store) = open().await;
    drop(store);
    // Reopening is a no-op migration.
    let writer = Writer::open(&cfg).await.expect("reopen");
    assert_eq!(writer.active_table(), 0);
    assert!(!writer.rotation_pending());
    let mut p = probe(&cfg).await;
    assert_eq!(count(&mut p, "PRAGMA page_size").await, 4096);
    let mode: String = sqlx::query_scalar("PRAGMA journal_mode")
        .fetch_one(&mut p)
        .await
        .unwrap();
    assert_eq!(mode, "wal");
    assert_eq!(
        count(
            &mut p,
            "SELECT value FROM meta WHERE key = 'schema_version'"
        )
        .await,
        i64::from(arena_store::SCHEMA_VERSION)
    );
    close(p).await;
}

#[tokio::test]
async fn newer_schema_is_refused() {
    let (_dir, cfg, store) = open().await;
    drop(store);
    let mut p = probe(&cfg).await;
    sqlx::query("UPDATE meta SET value = 99 WHERE key = 'schema_version'")
        .execute(&mut p)
        .await
        .unwrap();
    close(p).await;
    match Writer::open(&cfg).await {
        Err(StoreError::SchemaTooNew { found: 99, .. }) => {}
        other => panic!("expected SchemaTooNew, got {:?}", other.err()),
    }
}

#[tokio::test]
async fn batch_round_trip() {
    let (_dir, cfg, mut store) = open().await;
    let mut records = vec![create(100, 1, 2)];
    records.extend(moves(100, 1, 3));
    records.push(common::snapshot(100, 1, 2, 3));
    records.push(end_rec(100, Outcome::White, 1_800_000_100_000));
    let game = ended(100, 1, 2, Outcome::White, 1_800_000_100_000);
    let info = store
        .writer
        .write_batch(&records, std::slice::from_ref(&game))
        .await
        .unwrap();
    assert_eq!((info.records, info.archived, info.replayed), (6, 1, 0));
    assert_eq!(info.rating_failures, 0);

    let mut p = probe(&cfg).await;
    assert_eq!(count(&mut p, "SELECT COUNT(*) FROM journal_0").await, 6);
    assert_eq!(count(&mut p, "SELECT COUNT(*) FROM journal_1").await, 0);
    // The writer appends no End of its own: exactly the one in the batch.
    assert_eq!(
        count(&mut p, "SELECT COUNT(*) FROM journal_0 WHERE kind = 4").await,
        1
    );
    assert_eq!(
        count(&mut p, "SELECT value FROM meta WHERE key = 'id_high_water'").await,
        100
    );
    assert_eq!(count(&mut p, "SELECT COUNT(*) FROM user_game").await, 2);
    close(p).await;

    let read = store.reader.game(100).await.unwrap().expect("archived");
    assert_eq!(read.moves, game.moves);
    assert_eq!(read.clk_cs, game.clk_cs);
    assert_eq!(read.summary.header, game.header);
    assert_eq!(read.summary.status, game.status);
    assert_eq!(read.summary.outcome, Outcome::White);
    assert_eq!(read.summary.end_ms, game.end_ms);
    assert_eq!(read.summary.plies, 16);
    assert!(store.reader.game(101).await.unwrap().is_none());
    assert_eq!(store.writer.stats().batches, 1);
}

#[tokio::test]
async fn rating_seeds_from_hints_and_updates_symmetrically() {
    let (_dir, _cfg, mut store) = open().await;
    let mut game = ended(7, 1, 2, Outcome::White, 1_800_000_050_000);
    game.rating_hints = [1800, 1800];
    let info = store.writer.write_batch(&[], &[game]).await.unwrap();
    assert_eq!(info.rating_failures, 0);

    let w = store.reader.rating(1, 1).await.unwrap().expect("white row");
    let b = store.reader.rating(2, 1).await.unwrap().expect("black row");
    assert_eq!((w.nb, b.nb), (1, 1));
    assert_eq!(
        (w.last_ms, b.last_ms),
        (1_800_000_050_000, 1_800_000_050_000)
    );
    assert!(w.mu_display > 1800.0 && b.mu_display < 1800.0);
    // Equal ratings and deviations: the update is exactly mirrored.
    assert!((w.mu_display - 1800.0 - (1800.0 - b.mu_display)).abs() < 1e-9);
    assert_eq!(w.rd, b.rd);
    // The other perf is untouched.
    assert!(store.reader.rating(1, 2).await.unwrap().is_none());

    let archived = store.reader.game(7).await.unwrap().unwrap();
    let RatingOutcome::Applied([wc, bc]) = archived.summary.rating else {
        panic!("rating not applied: {:?}", archived.summary.rating);
    };
    assert_eq!((wc.before, bc.before), (1800, 1800));
    assert_eq!(wc.delta, -bc.delta);
    assert!(wc.delta > 0);
    assert_eq!(
        i16::try_from(w.mu_display.round() as i64).unwrap(),
        1800 + wc.delta
    );
}

#[tokio::test]
async fn a_hint_only_seeds_a_missing_row() {
    let (_dir, _cfg, mut store) = open().await;
    let first = ended(1, 1, 2, Outcome::Draw, 1_800_000_010_000);
    store.writer.write_batch(&[], &[first]).await.unwrap();
    let before = store.reader.rating(1, 1).await.unwrap().unwrap();
    let mut second = ended(2, 1, 2, Outcome::Draw, 1_800_000_020_000);
    second.rating_hints = [2800, 400];
    store.writer.write_batch(&[], &[second]).await.unwrap();
    let after = store.reader.rating(1, 1).await.unwrap().unwrap();
    assert_eq!(after.nb, 2);
    assert!(
        (after.mu_display - before.mu_display).abs() < 50.0,
        "hint 2800 was ignored"
    );
}

#[tokio::test]
async fn rating_error_leaves_both_rows_unchanged() {
    let (_dir, cfg, mut store) = open().await;
    // White's stored row is corrupt (sigma above the ceiling); black has no row at all.
    let mut p = probe(&cfg).await;
    sqlx::query("INSERT INTO rating VALUES (1, 1, 1500.0, 200.0, 5.0, 9, 123)")
        .execute(&mut p)
        .await
        .unwrap();
    let game = ended(5, 1, 2, Outcome::White, 1_800_000_030_000);
    let info = store.writer.write_batch(&[], &[game]).await.unwrap();
    assert_eq!((info.archived, info.rating_failures), (1, 1));
    assert_eq!(store.writer.stats().rating_failures, 1);

    let row: (f64, f64, f64, i64, i64) =
        sqlx::query_as("SELECT mu_display, rd, sigma, nb, last_ms FROM rating WHERE user_id = 1")
            .fetch_one(&mut p)
            .await
            .unwrap();
    assert_eq!(row, (1500.0, 200.0, 5.0, 9, 123));
    assert_eq!(
        count(&mut p, "SELECT COUNT(*) FROM rating WHERE user_id = 2").await,
        0
    );
    close(p).await;
    let archived = store.reader.game(5).await.unwrap().unwrap();
    assert_eq!(archived.summary.rating, RatingOutcome::Failed);
    assert_eq!(
        archived.moves.len(),
        16,
        "the game itself is still archived"
    );
}

#[tokio::test]
async fn unrated_and_undecided_games_do_not_touch_ratings() {
    let (_dir, _cfg, mut store) = open().await;
    let mut casual = ended(1, 1, 2, Outcome::White, 1_800_000_010_000);
    casual.header.rated = false;
    let aborted = ended(2, 3, 4, Outcome::None, 1_800_000_020_000);
    store
        .writer
        .write_batch(&[], &[casual, aborted])
        .await
        .unwrap();
    for user in 1..=4 {
        assert!(store.reader.rating(user, 1).await.unwrap().is_none());
    }
    assert_eq!(
        store.reader.game(1).await.unwrap().unwrap().summary.rating,
        RatingOutcome::Unrated
    );
    assert_eq!(
        store.reader.game(2).await.unwrap().unwrap().summary.rating,
        RatingOutcome::Unrated
    );
}

#[tokio::test]
async fn archiving_is_idempotent() {
    let (_dir, cfg, mut store) = open().await;
    let game = ended(9, 1, 2, Outcome::Black, 1_800_000_040_000);
    store
        .writer
        .write_batch(
            &[end_rec(9, Outcome::Black, game.end_ms)],
            std::slice::from_ref(&game),
        )
        .await
        .unwrap();
    let first = store.reader.rating(1, 1).await.unwrap().unwrap();
    // A replayed batch (same ended game) is ignored: no second rating step.
    let info = store
        .writer
        .write_batch(&[end_rec(9, Outcome::Black, game.end_ms)], &[game])
        .await
        .unwrap();
    assert_eq!((info.archived, info.replayed), (0, 1));
    assert_eq!(store.reader.rating(1, 1).await.unwrap().unwrap(), first);
    assert_eq!(first.nb, 1);
    let mut p = probe(&cfg).await;
    assert_eq!(count(&mut p, "SELECT COUNT(*) FROM game").await, 1);
    assert_eq!(count(&mut p, "SELECT COUNT(*) FROM user_game").await, 2);
    close(p).await;
}

#[tokio::test]
async fn two_games_of_one_user_in_a_batch_chain_their_ratings() {
    let (_dir, _cfg, mut store) = open().await;
    let a = ended(1, 1, 2, Outcome::White, 1_800_000_010_000);
    let b = ended(2, 1, 3, Outcome::White, 1_800_000_020_000);
    store.writer.write_batch(&[], &[a, b]).await.unwrap();
    assert_eq!(store.reader.rating(1, 1).await.unwrap().unwrap().nb, 2);
}

#[tokio::test]
async fn a_failed_batch_leaves_nothing_visible() {
    let (_dir, cfg, mut store) = open().await;
    let mut p = probe(&cfg).await;
    // Fault injection: the game row is inserted, then the user_game insert aborts.
    sqlx::query(
        "CREATE TRIGGER inject BEFORE INSERT ON user_game BEGIN SELECT RAISE(ABORT, 'injected'); END",
    )
    .execute(&mut p)
    .await
    .unwrap();

    let mut records = vec![create(50, 1, 2)];
    records.extend(moves(50, 1, 2));
    let game = ended(50, 1, 2, Outcome::White, 1_800_000_060_000);
    let result = store
        .writer
        .write_batch(&records, std::slice::from_ref(&game))
        .await;
    assert!(matches!(result, Err(StoreError::Sql(_))), "{result:?}");
    for table in ["journal_0", "journal_1", "game", "user_game", "rating"] {
        assert_eq!(
            count(&mut p, &format!("SELECT COUNT(*) FROM {table}")).await,
            0,
            "{table}"
        );
    }
    assert_eq!(
        count(&mut p, "SELECT value FROM meta WHERE key = 'id_high_water'").await,
        0
    );
    assert_eq!(store.writer.stats().batches, 0);

    // The same batch goes through once the fault is gone.
    sqlx::query("DROP TRIGGER inject")
        .execute(&mut p)
        .await
        .unwrap();
    let info = store.writer.write_batch(&records, &[game]).await.unwrap();
    assert_eq!((info.records, info.archived), (3, 1));
    assert_eq!(count(&mut p, "SELECT COUNT(*) FROM journal_0").await, 3);
    close(p).await;
}

#[tokio::test]
async fn busy_is_retried_a_bounded_number_of_times() {
    let dir = tempfile::tempdir().unwrap();
    let mut cfg = config(dir.path());
    cfg.writer_busy_timeout = std::time::Duration::from_millis(10);
    cfg.busy_retries = 3;
    cfg.busy_backoff = std::time::Duration::from_millis(5);
    let mut store = Store::open(&cfg).await.unwrap();

    let mut holder = probe(&cfg).await;
    sqlx::query("BEGIN IMMEDIATE")
        .execute(&mut holder)
        .await
        .unwrap();
    let records = [create(1, 1, 2)];
    match store.writer.write_batch(&records, &[]).await {
        Err(StoreError::Busy { retries: 3 }) => {}
        other => panic!("expected Busy after 3 retries, got {other:?}"),
    }
    assert_eq!(
        count(&mut holder, "SELECT COUNT(*) FROM journal_0").await,
        0
    );
    sqlx::query("ROLLBACK").execute(&mut holder).await.unwrap();
    close(holder).await;
    store.writer.write_batch(&records, &[]).await.unwrap();
}

#[tokio::test]
async fn busy_that_clears_is_retried_to_success() {
    let dir = tempfile::tempdir().unwrap();
    let mut cfg = config(dir.path());
    cfg.writer_busy_timeout = std::time::Duration::from_millis(10);
    cfg.busy_retries = 50;
    cfg.busy_backoff = std::time::Duration::from_millis(10);
    let mut store = Store::open(&cfg).await.unwrap();

    let mut holder = probe(&cfg).await;
    sqlx::query("BEGIN IMMEDIATE")
        .execute(&mut holder)
        .await
        .unwrap();
    let release = tokio::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_millis(120)).await;
        sqlx::query("ROLLBACK").execute(&mut holder).await.unwrap();
        close(holder).await;
    });
    let info = store
        .writer
        .write_batch(&[create(1, 1, 2)], &[])
        .await
        .unwrap();
    release.await.unwrap();
    assert!(info.retries > 0, "{info:?}");
    assert_eq!(store.writer.stats().busy_retries, u64::from(info.retries));
}

#[tokio::test]
async fn user_games_page_newest_first_with_a_stable_cursor() {
    let (_dir, _cfg, mut store) = open().await;
    // 25 games of user 7; ids 1..=25, end times in pairs so the id breaks ties.
    for id in 1..=25u64 {
        let opponent = 100 + id;
        let game = ended(
            id,
            7,
            opponent,
            Outcome::White,
            1_800_000_000_000 + (id / 2) * 1000,
        );
        store.writer.write_batch(&[], &[game]).await.unwrap();
    }
    let mut seen = Vec::new();
    let mut after: Option<GameCursor> = None;
    loop {
        let page = store.reader.user_games(7, after, 10).await.unwrap();
        if page.is_empty() {
            break;
        }
        assert!(page.len() <= 10);
        after = page.last().map(|g| g.cursor());
        seen.extend(page.iter().map(|g| g.header.game_id));
    }
    let expected: Vec<u64> = (1..=25).rev().collect();
    assert_eq!(seen, expected);
    assert!(
        store
            .reader
            .user_games(8, None, 10)
            .await
            .unwrap()
            .is_empty()
    );
    // A huge limit is capped.
    assert_eq!(
        store
            .reader
            .user_games(7, None, u32::MAX)
            .await
            .unwrap()
            .len(),
        25
    );
}

#[tokio::test]
async fn feed_continues_after_an_id() {
    let (_dir, _cfg, mut store) = open().await;
    for id in [10u64, 20, 30, 40, 50] {
        let game = ended(id, 1, 2, Outcome::Draw, 1_800_000_000_000 + id);
        store.writer.write_batch(&[], &[game]).await.unwrap();
    }
    let ids = |page: Vec<arena_store::GameSummary>| -> Vec<u64> {
        page.iter().map(|g| g.header.game_id).collect()
    };
    assert_eq!(ids(store.reader.feed(0, 3).await.unwrap()), [10, 20, 30]);
    assert_eq!(ids(store.reader.feed(30, 3).await.unwrap()), [40, 50]);
    assert_eq!(ids(store.reader.feed(25, 1).await.unwrap()), [30]);
    assert!(store.reader.feed(50, 3).await.unwrap().is_empty());
}

#[tokio::test]
async fn pgn_has_headers_clocks_and_the_stored_result() {
    let (_dir, _cfg, mut store) = open().await;
    let game = ended(77, 1, 2, Outcome::White, 1_800_000_050_000);
    store.writer.write_batch(&[], &[game]).await.unwrap();
    let pgn = store.reader.pgn(77).await.unwrap().expect("pgn");
    assert!(
        pgn.contains("[White \"1\"]") && pgn.contains("[Black \"2\"]"),
        "{pgn}"
    );
    assert!(pgn.contains("[TimeControl \"180+2\"]"), "{pgn}");
    assert!(pgn.contains("[Termination \"Normal\"]"), "{pgn}");
    assert!(pgn.contains("[WhiteElo \"1500\"]"), "{pgn}");
    assert!(pgn.contains("[Result \"1-0\"]"), "{pgn}");
    assert!(pgn.contains("1. e4 { [%clk"), "{pgn}");
    assert!(pgn.trim_end().ends_with("1-0"), "{pgn}");

    let drawn = ended(78, 1, 2, Outcome::Draw, 1_800_000_060_000);
    store.writer.write_batch(&[], &[drawn]).await.unwrap();
    let pgn = store.reader.pgn(78).await.unwrap().unwrap();
    assert!(pgn.contains("[Result \"1/2-1/2\"]"), "{pgn}");
    assert!(store.reader.pgn(79).await.unwrap().is_none());
}

#[tokio::test]
async fn a_tiny_hint_is_clamped_into_the_valid_range() {
    // A hint of 1 (positive but absurd) is clamped to the floor, never stored out of range.
    let (_dir, _cfg, mut store) = open().await;
    let mut game = ended(3, 1, 2, Outcome::Draw, 1_800_000_010_000);
    game.rating_hints = [1, 1];
    store.writer.write_batch(&[], &[game]).await.unwrap();
    let w = store.reader.rating(1, 1).await.unwrap().unwrap();
    assert!(w.mu_display >= RATING_FLOOR - 1.0);
    assert!(w.validate().is_ok());
}
