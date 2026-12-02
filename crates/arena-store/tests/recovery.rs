//! Rotation, recovery and journal damage.

mod common;

use std::time::{Duration, Instant};

use arena_core::{
    codec::{JournalRec, Outcome},
    ids::GameId,
};
use arena_store::{RecoveredGame, Recovery, Rotator, Store, StoreConfig, StoreError, Writer};
use common::{close, config, count, create, end_rec, ended, moves, probe, snapshot};

async fn open() -> (tempfile::TempDir, StoreConfig, Store) {
    let dir = tempfile::tempdir().expect("tempdir");
    let cfg = config(dir.path());
    let store = Store::open(&cfg).await.expect("open store");
    (dir, cfg, store)
}

fn by_id(rec: &Recovery, id: u64) -> &RecoveredGame {
    rec.games
        .iter()
        .find(|g| g.snapshot.game_id() == id)
        .unwrap_or_else(|| panic!("game {id} not recovered"))
}

fn tail_plies(game: &RecoveredGame) -> Vec<u32> {
    game.tail.iter().map(|m| m.ply).collect()
}

#[tokio::test]
async fn a_create_and_its_moves_recover_as_a_header_only_snapshot_plus_tail() {
    let (_dir, _cfg, mut store) = open().await;
    let mut records = vec![create(10, 1, 2)];
    records.extend(moves(10, 1, 4));
    store.writer.write_batch(&records, &[]).await.unwrap();

    let rec = store.reader.recover().await.unwrap();
    assert_eq!(rec.games.len(), 1);
    let game = by_id(&rec, 10);
    assert!(game.snapshot.moves.is_empty());
    assert_eq!(game.snapshot.white_cs, 18_000);
    assert_eq!(game.snapshot.black_cs, 18_000);
    assert_eq!(game.snapshot.header.white, 1);
    assert_eq!(tail_plies(game), [1, 2, 3, 4]);
    assert!(rec.needs_archive.is_empty());
    assert_eq!(rec.max_game_id.map(GameId::get), Some(10));
}

#[tokio::test]
async fn the_newest_snapshot_wins_and_replayed_moves_dedupe() {
    let (_dir, _cfg, mut store) = open().await;
    let mut records = vec![create(10, 1, 2)];
    records.extend(moves(10, 1, 2));
    records.push(snapshot(10, 1, 2, 2));
    records.extend(moves(10, 1, 4)); // 1 and 2 replayed, 3 and 4 new
    records.push(snapshot(10, 1, 2, 4));
    records.extend(moves(10, 5, 5));
    records.extend(moves(10, 5, 5)); // a replayed batch appends the move again
    store.writer.write_batch(&records, &[]).await.unwrap();

    let rec = store.reader.recover().await.unwrap();
    let game = by_id(&rec, 10);
    assert_eq!(game.snapshot.moves.len(), 4);
    assert_eq!(tail_plies(game), [5]);
}

#[tokio::test]
async fn a_gap_in_the_tail_stops_it_and_is_counted() {
    let (_dir, _cfg, mut store) = open().await;
    let mut records = vec![create(10, 1, 2)];
    records.extend(moves(10, 1, 2));
    records.extend(moves(10, 4, 5));
    store.writer.write_batch(&records, &[]).await.unwrap();
    let rec = store.reader.recover().await.unwrap();
    assert_eq!(tail_plies(by_id(&rec, 10)), [1, 2]);
    assert_eq!(rec.stats.gaps, 1);
}

#[tokio::test]
async fn ended_games_are_not_live_and_orphan_moves_are_counted() {
    let (_dir, _cfg, mut store) = open().await;
    let end_ms = 1_800_000_100_000;
    let mut records = vec![create(10, 1, 2), create(11, 3, 4)];
    records.extend(moves(10, 1, 3));
    records.push(end_rec(10, Outcome::Black, end_ms));
    records.extend(moves(12, 1, 2)); // header never journaled (rotated away)
    let game = ended(10, 1, 2, Outcome::Black, end_ms);
    store.writer.write_batch(&records, &[game]).await.unwrap();

    let rec = store.reader.recover().await.unwrap();
    assert_eq!(rec.games.len(), 1);
    assert_eq!(rec.games[0].snapshot.game_id(), 11);
    assert!(rec.needs_archive.is_empty());
    assert_eq!((rec.stats.archived, rec.stats.orphans), (1, 1));
    assert_eq!(rec.max_game_id.map(GameId::get), Some(12));
}

#[tokio::test]
async fn an_end_without_an_archive_row_is_reported_and_repaired() {
    let (_dir, _cfg, mut store) = open().await;
    let end_ms = 1_800_000_100_000;
    let mut records = vec![create(10, 1, 2)];
    records.extend(moves(10, 1, 6));
    records.push(end_rec(10, Outcome::White, end_ms));
    store.writer.write_batch(&records, &[]).await.unwrap();

    let rec = store.reader.recover().await.unwrap();
    assert!(rec.games.is_empty());
    assert_eq!(rec.needs_archive.len(), 1);
    let repair = &rec.needs_archive[0];
    assert_eq!(repair.header.game_id, 10);
    assert_eq!((repair.outcome, repair.end_ms), (Outcome::White, end_ms));
    assert_eq!(repair.moves, common::legal_moves(6));
    assert_eq!(repair.clk_cs.len(), 6);

    let info = store
        .writer
        .write_batch(&[], &rec.needs_archive)
        .await
        .unwrap();
    assert_eq!((info.records, info.archived), (0, 1));
    let archived = store.reader.game(10).await.unwrap().expect("repaired");
    assert_eq!(archived.moves, common::legal_moves(6));
    assert_eq!(store.reader.rating(1, 1).await.unwrap().unwrap().nb, 1);

    let again = store.reader.recover().await.unwrap();
    assert!(again.needs_archive.is_empty());
    assert_eq!(again.stats.archived, 1);
}

#[tokio::test]
async fn an_end_with_no_header_and_no_archive_is_unrepairable() {
    let (_dir, _cfg, mut store) = open().await;
    store
        .writer
        .write_batch(&[end_rec(10, Outcome::White, 1)], &[])
        .await
        .unwrap();
    let rec = store.reader.recover().await.unwrap();
    assert!(rec.needs_archive.is_empty());
    assert_eq!(rec.stats.unrepairable, 1);
}

#[tokio::test]
async fn rotation_deletes_the_old_table_and_recovery_survives_without_the_create() {
    let (_dir, cfg, mut store) = open().await;
    // Epoch 0: A and B live, C ends.
    let mut records = vec![create(1, 1, 2), create(2, 3, 4), create(3, 5, 6)];
    records.extend(moves(1, 1, 3));
    records.extend(moves(2, 1, 1));
    records.extend(moves(3, 1, 2));
    records.push(end_rec(3, Outcome::Draw, 1_800_000_100_000));
    let game_c = ended(3, 5, 6, Outcome::Draw, 1_800_000_100_000);
    store.writer.write_batch(&records, &[game_c]).await.unwrap();

    let begun = store.writer.begin_rotation().await.unwrap();
    assert_eq!((begun.table, begun.restarted), (1, false));
    assert!(store.writer.rotation_pending());
    // The snapshot pass writes into the new table while play continues.
    let mut pass = vec![snapshot(1, 1, 2, 3), snapshot(2, 3, 4, 1)];
    pass.extend(moves(1, 4, 4));
    store.writer.write_batch(&pass, &[]).await.unwrap();

    let done = store.writer.finish_rotation().await.unwrap();
    assert_eq!(done.table, 0);
    assert_eq!(done.rows_deleted, 3 + 3 + 1 + 2 + 1);
    assert!(!store.writer.rotation_pending());
    let mut p = probe(&cfg).await;
    assert_eq!(count(&mut p, "SELECT COUNT(*) FROM journal_0").await, 0);
    assert_eq!(count(&mut p, "SELECT COUNT(*) FROM journal_1").await, 3);
    close(p).await;

    let rec = store.reader.recover().await.unwrap();
    assert_eq!(rec.games.len(), 2, "C ended and is gone with the old table");
    let a = by_id(&rec, 1);
    assert_eq!(a.snapshot.moves.len(), 3);
    assert_eq!(tail_plies(a), [4]);
    assert_eq!(by_id(&rec, 2).snapshot.moves.len(), 1);
    assert_eq!(rec.max_game_id.map(GameId::get), Some(3));

    // The next rotation flips back to table 0, which is empty again.
    let second = store.writer.begin_rotation().await.unwrap();
    assert_eq!(second.table, 0);
    assert_eq!(store.writer.stats().rotations_begun, 2);
}

#[tokio::test]
async fn a_crash_between_begin_and_finish_recovers_from_both_tables() {
    let (_dir, cfg, mut store) = open().await;
    let mut records = vec![create(1, 1, 2), create(2, 3, 4)];
    records.extend(moves(1, 1, 3));
    records.extend(moves(2, 1, 2));
    store.writer.write_batch(&records, &[]).await.unwrap();
    store.writer.begin_rotation().await.unwrap();
    // Game 1 got its snapshot; game 2 did not yet and moves on in the new table.
    let mut pass = vec![snapshot(1, 1, 2, 3)];
    pass.extend(moves(2, 3, 3));
    pass.extend(moves(1, 4, 4));
    store.writer.write_batch(&pass, &[]).await.unwrap();
    drop(store); // crash: the rotation is never finished

    let store = Store::open(&cfg).await.unwrap();
    assert!(store.writer.rotation_pending());
    let rec = store.reader.recover().await.unwrap();
    assert_eq!(rec.games.len(), 2);
    let one = by_id(&rec, 1);
    assert_eq!((one.snapshot.moves.len(), tail_plies(one)), (3, vec![4]));
    // Game 2: Create and plies 1 and 2 from the old table, ply 3 from the new one.
    let two = by_id(&rec, 2);
    assert!(two.snapshot.moves.is_empty());
    assert_eq!(tail_plies(two), [1, 2, 3]);
    assert_eq!(two.snapshot.header.white, 3);
}

#[tokio::test]
async fn after_a_restart_the_pending_rotation_is_due_and_restarts_in_place() {
    let (_dir, cfg, mut store) = open().await;
    store
        .writer
        .write_batch(&[create(1, 1, 2)], &[])
        .await
        .unwrap();
    store.writer.begin_rotation().await.unwrap();
    drop(store);

    let mut writer = Writer::open(&cfg).await.unwrap();
    assert_eq!(writer.active_table(), 1);
    let now = Instant::now();
    let mut rotator = Rotator::new(&writer, Duration::from_secs(20), now);
    assert!(rotator.due(now), "a pending rotation is due at once");
    let begun = rotator.begin(&mut writer).await.unwrap();
    assert_eq!((begun.table, begun.restarted), (1, true), "no second flip");
    assert!(rotator.is_pending() && !rotator.due(now + Duration::from_secs(999)));

    writer
        .write_batch(&[snapshot(1, 1, 2, 2)], &[])
        .await
        .unwrap();
    let done = rotator.confirm(&mut writer, now).await.unwrap();
    assert_eq!((done.table, done.rows_deleted), (0, 1));
    assert!(!rotator.due(now + Duration::from_secs(19)));
    assert!(rotator.due(now + Duration::from_secs(20)));
    assert!(matches!(
        rotator.confirm(&mut writer, now).await,
        Err(StoreError::NoRotationPending)
    ));
    assert!(matches!(
        writer.finish_rotation().await,
        Err(StoreError::NoRotationPending)
    ));
}

#[tokio::test]
async fn damaged_rows_are_skipped_and_counted() {
    let (_dir, cfg, mut store) = open().await;
    let mut good = vec![create(10, 1, 2)];
    good.extend(moves(10, 1, 2));
    store.writer.write_batch(&good, &[]).await.unwrap();

    let mut payload = Vec::new();
    moves(10, 3, 3)[0].encode(&mut payload).unwrap();
    let truncated = &payload[..payload.len() - 2];
    let mut p = probe(&cfg).await;
    for (game_id, bytes) in [
        (10_i64, truncated.to_vec()), // torn record
        (10, vec![0xff, 0xff, 0xff]), // garbage
        (11, payload.clone()),        // decodes, but belongs to game 10
    ] {
        sqlx::query("INSERT INTO journal_0(game_id, kind, ply, payload) VALUES (?, 2, 3, ?)")
            .bind(game_id)
            .bind(bytes)
            .execute(&mut p)
            .await
            .unwrap();
    }
    close(p).await;
    // A good record after the damage still counts.
    store
        .writer
        .write_batch(&moves(10, 3, 3), &[])
        .await
        .unwrap();

    let rec = store.reader.recover().await.unwrap();
    assert_eq!(rec.stats.bad_rows, 3);
    assert_eq!(tail_plies(by_id(&rec, 10)), [1, 2, 3]);
    assert_eq!(rec.stats.rows, 3 + 3 + 1);
}

#[tokio::test]
async fn cold_open_with_40k_live_games() {
    let dir = tempfile::tempdir().unwrap();
    let cfg = config(dir.path());
    let mut store = Store::open(&cfg).await.unwrap();
    const GAMES: u64 = 40_000;
    let mut batch: Vec<JournalRec> = Vec::new();
    let line = common::legal_moves(6);
    for id in 1..=GAMES {
        // Create, a snapshot at ply 4, then two tail moves: 4 rows per game.
        batch.push(create(id, id * 2, id * 2 + 1));
        batch.push(snapshot(id, id * 2, id * 2 + 1, 4));
        batch.push(common::mv(id, 5, line[4]));
        batch.push(common::mv(id, 6, line[5]));
        if batch.len() >= 2048 {
            store.writer.write_batch(&batch, &[]).await.unwrap();
            batch.clear();
        }
    }
    store.writer.write_batch(&batch, &[]).await.unwrap();
    drop(store);

    let started = Instant::now();
    let store = Store::open(&cfg).await.unwrap();
    let rec = store.reader.recover().await.unwrap();
    let elapsed = started.elapsed();
    eprintln!(
        "cold open: {} games, {} rows in {elapsed:?} (debug build)",
        rec.games.len(),
        rec.stats.rows
    );
    assert_eq!(rec.games.len(), GAMES as usize);
    assert_eq!(rec.stats.rows, GAMES * 4);
    assert!(
        rec.games
            .iter()
            .all(|g| g.snapshot.moves.len() == 4 && g.tail.len() == 2)
    );
    assert_eq!(rec.max_game_id.map(GameId::get), Some(GAMES));
    assert!(elapsed < Duration::from_secs(30), "{elapsed:?}");
}

#[tokio::test]
async fn a_stale_or_replayed_snapshot_never_rolls_a_game_back() {
    let (_dir, _cfg, mut store) = open().await;
    // Game 30: snapshot at ply 4, moves 5 and 6, then a replayed older snapshot (ply 3).
    let mut records = vec![create(30, 1, 2)];
    records.extend(moves(30, 1, 4));
    records.push(snapshot(30, 1, 2, 4));
    records.extend(moves(30, 5, 6));
    records.push(snapshot(30, 1, 2, 3));
    // Game 31: no snapshot yet, moves 1..5, then a reordered snapshot at ply 3.
    records.push(create(31, 3, 4));
    records.extend(moves(31, 1, 5));
    records.push(snapshot(31, 3, 4, 3));
    // Game 32: a snapshot at exactly the reconstructed ply is accepted and replaces the tail.
    records.push(create(32, 5, 6));
    records.extend(moves(32, 1, 3));
    records.push(snapshot(32, 5, 6, 3));
    store.writer.write_batch(&records, &[]).await.unwrap();

    let rec = store.reader.recover().await.unwrap();
    assert_eq!(rec.stats.stale_snapshots, 2);
    let a = by_id(&rec, 30);
    assert_eq!((a.snapshot.moves.len(), tail_plies(a)), (4, vec![5, 6]));
    let b = by_id(&rec, 31);
    assert_eq!(
        (b.snapshot.moves.len(), tail_plies(b)),
        (0, vec![1, 2, 3, 4, 5])
    );
    let c = by_id(&rec, 32);
    assert_eq!((c.snapshot.moves.len(), tail_plies(c)), (3, vec![]));
}

#[tokio::test]
async fn an_archived_game_is_never_resurrected_even_if_its_end_row_is_damaged() {
    let (_dir, cfg, mut store) = open().await;
    let end_ms = 1_800_000_100_000;
    let mut records = vec![create(20, 1, 2), create(21, 3, 4)];
    records.extend(moves(20, 1, 3));
    records.push(end_rec(20, Outcome::White, end_ms));
    records.extend(moves(22, 1, 2)); // an orphan whose game row exists (header rotated away)
    let archived = [
        ended(20, 1, 2, Outcome::White, end_ms),
        ended(22, 5, 6, Outcome::Draw, end_ms),
    ];
    store.writer.write_batch(&records, &archived).await.unwrap();

    let mut p = probe(&cfg).await;
    sqlx::query("UPDATE journal_0 SET payload = x'ffffff' WHERE game_id = 20 AND kind = 4")
        .execute(&mut p)
        .await
        .unwrap();
    close(p).await;

    let rec = store.reader.recover().await.unwrap();
    assert_eq!(rec.stats.bad_rows, 1);
    let live: Vec<u64> = rec.games.iter().map(|g| g.snapshot.game_id()).collect();
    assert_eq!(live, [21], "game 20 is archived and must stay finished");
    assert!(rec.needs_archive.is_empty());
    assert_eq!((rec.stats.archived, rec.stats.orphans), (2, 0));
}
