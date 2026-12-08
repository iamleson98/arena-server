//! Names, the rating push data, the leaderboard and the season reads (migration 0002).

mod common;

use std::sync::Arc;

use arena_core::{
    codec::{FLAG_CHALLENGE, Outcome},
    glicko2::Rating,
    season::SeasonRow,
};
use arena_store::{
    EndedGame, LEADERBOARD_SCAN, LeaderboardQuery, RatedGame, RatedResult, RatedSide,
    RatingOutcome, Store, StoreConfig, StoreError,
};
use common::{close, config, count, ended, probe};
use sqlx::{ConnectOptions, sqlite::SqliteConnectOptions};

const T: u64 = 1_800_000_100_000;

async fn open() -> (tempfile::TempDir, StoreConfig, Store) {
    let dir = tempfile::tempdir().expect("tempdir");
    let cfg = config(dir.path());
    let store = Store::open(&cfg).await.expect("open store");
    (dir, cfg, store)
}

fn named(mut game: EndedGame, white: &str, black: &str) -> EndedGame {
    game.names = Some([Arc::from(white), Arc::from(black)]);
    game
}

#[tokio::test]
async fn a_version_1_database_migrates_and_keeps_its_rows() {
    let dir = tempfile::tempdir().expect("tempdir");
    let cfg = config(dir.path());
    let mut v1 = SqliteConnectOptions::new()
        .filename(&cfg.path)
        .create_if_missing(true)
        .connect()
        .await
        .expect("create v1 database");
    sqlx::raw_sql(include_str!("../migrations/0001_init.sql"))
        .execute(&mut v1)
        .await
        .unwrap();
    sqlx::raw_sql(
        "UPDATE meta SET value = 1 WHERE key = 'schema_version'; \
         INSERT INTO rating VALUES (7, 1, 1700.0, 80.0, 0.06, 40, 1800000000000);",
    )
    .execute(&mut v1)
    .await
    .unwrap();
    close(v1).await;

    let store = Store::open(&cfg).await.expect("migrate");
    let mut p = probe(&cfg).await;
    assert_eq!(
        count(
            &mut p,
            "SELECT value FROM meta WHERE key = 'schema_version'"
        )
        .await,
        i64::from(arena_store::SCHEMA_VERSION)
    );
    assert_eq!(count(&mut p, "SELECT COUNT(*) FROM player").await, 0);
    assert_eq!(
        count(
            &mut p,
            "SELECT COUNT(*) FROM sqlite_master WHERE type = 'index' \
             AND name IN ('rating_by_perf', 'game_by_end')"
        )
        .await,
        2
    );
    close(p).await;
    let board = store
        .reader
        .leaderboard(&LeaderboardQuery {
            perf: 1,
            min_games: 0,
            max_rd: 500.0,
            active_since_ms: 0,
            limit: 10,
            scan_cap: LEADERBOARD_SCAN,
        })
        .await
        .unwrap();
    assert_eq!(board.len(), 1);
    assert_eq!((board[0].user, board[0].name.as_deref()), (7, None));
    assert_eq!(board[0].rating.mu_display, 1700.0);
}

#[tokio::test]
async fn names_are_upserted_newest_game_first_and_recovered_games_never_overwrite() {
    let (_dir, _cfg, mut store) = open().await;
    let g1 = named(ended(1, 1, 2, Outcome::White, T + 10), "Anh", "Binh");
    let g2 = named(ended(2, 1, 3, Outcome::Draw, T + 30), "Anh2", "Chi");
    // Ended before g2 but archived after it: its older name for user 1 is ignored.
    let g3 = named(ended(3, 1, 3, Outcome::Draw, T + 20), "Anh-old", "Chi-old");
    // A recovered game carries no names.
    let g4 = ended(4, 2, 3, Outcome::Black, T + 40);
    store.writer.write_batch(&[], &[g1]).await.unwrap();
    store.writer.write_batch(&[], &[g2, g3, g4]).await.unwrap();

    let mut users: Vec<u64> = (100..700).collect();
    users.extend([3, 1, 2, 9]);
    let names = store.reader.names(&users).await.unwrap();
    assert_eq!(names.len(), 3);
    assert_eq!(names[&1], "Anh2");
    assert_eq!(names[&2], "Binh");
    assert_eq!(names[&3], "Chi");
    assert!(store.reader.names(&[]).await.unwrap().is_empty());
}

#[tokio::test]
async fn a_rolled_back_archive_writes_no_player_row() {
    let (_dir, cfg, mut store) = open().await;
    let mut p = probe(&cfg).await;
    // The first game's names are written, then the second game's archive aborts.
    sqlx::query(
        "CREATE TRIGGER inject BEFORE INSERT ON user_game WHEN NEW.game_id = 2 \
         BEGIN SELECT RAISE(ABORT, 'injected'); END",
    )
    .execute(&mut p)
    .await
    .unwrap();
    let games = [
        named(ended(1, 1, 2, Outcome::White, T), "Anh", "Binh"),
        named(ended(2, 3, 4, Outcome::White, T), "Chi", "Dung"),
    ];
    let result = store.writer.write_batch(&[], &games).await;
    assert!(matches!(result, Err(StoreError::Sql(_))), "{result:?}");
    assert_eq!(count(&mut p, "SELECT COUNT(*) FROM player").await, 0);
    assert_eq!(count(&mut p, "SELECT COUNT(*) FROM game").await, 0);

    sqlx::query("DROP TRIGGER inject")
        .execute(&mut p)
        .await
        .unwrap();
    let info = store.writer.write_batch(&[], &games).await.unwrap();
    assert_eq!(info.archived, 2);
    assert_eq!(count(&mut p, "SELECT COUNT(*) FROM player").await, 4);
    close(p).await;
}

#[tokio::test]
async fn commit_info_lists_rated_games_only() {
    let (_dir, _cfg, mut store) = open().await;
    let rated = ended(1, 1, 2, Outcome::White, T + 10);
    let mut casual = ended(2, 3, 4, Outcome::White, T + 20);
    casual.header.rated = false;
    let undecided = ended(3, 5, 6, Outcome::None, T + 30);
    let self_play = ended(4, 7, 7, Outcome::Draw, T + 40);
    let batch = [rated, casual, undecided, self_play];
    let info = store.writer.write_batch(&[], &batch).await.unwrap();
    assert_eq!((info.archived, info.rating_failures), (4, 1));

    let RatingOutcome::Applied(changes) =
        store.reader.game(1).await.unwrap().unwrap().summary.rating
    else {
        panic!("game 1 is rated");
    };
    let mut sides = [None; 2];
    for (i, user) in [1, 2].into_iter().enumerate() {
        let now: Rating = store.reader.rating(user, 1).await.unwrap().unwrap();
        sides[i] = Some(RatedSide {
            before: changes[i].before,
            after: now.display(),
            rd: now.rd_display(),
            delta: changes[i].delta,
        });
    }
    assert_eq!(
        info.ratings,
        vec![
            RatedGame {
                game_id: 1,
                perf: 1,
                users: [1, 2],
                result: RatedResult::Applied([sides[0].unwrap(), sides[1].unwrap()]),
            },
            RatedGame {
                game_id: 4,
                perf: 1,
                users: [7, 7],
                result: RatedResult::Failed,
            },
        ]
    );
    let [w, b] = [sides[0].unwrap(), sides[1].unwrap()];
    assert!(w.delta > 0 && b.delta < 0);
    assert_eq!((w.after - w.before, b.after - b.before), (w.delta, b.delta));

    // Replayed games are not pushed again.
    let again = store.writer.write_batch(&[], &batch).await.unwrap();
    assert_eq!((again.replayed, again.ratings.len()), (4, 0));
}

#[tokio::test]
async fn the_leaderboard_filters_orders_and_names() {
    let (_dir, cfg, store) = open().await;
    let mut p = probe(&cfg).await;
    // (user, perf, mu, rd, nb, last_ms)
    let rows: [(i64, i64, f64, f64, i64, i64); 8] = [
        (1, 1, 1900.0, 60.0, 50, 5_000),
        (2, 1, 2000.0, 60.0, 50, 5_000),
        (3, 1, 1900.0, 60.0, 50, 5_000),
        (4, 1, 2100.0, 150.0, 50, 5_000), // RD too high
        (5, 1, 2200.0, 60.0, 5, 5_000),   // too few games
        (6, 1, 2300.0, 60.0, 50, 999),    // inactive
        (7, 2, 2400.0, 60.0, 50, 5_000),  // other perf
        (8, 1, 1800.0, 110.0, 20, 1_000), // every limit exactly
    ];
    for (user, perf, mu, rd, nb, last) in rows {
        sqlx::query("INSERT INTO rating VALUES (?, ?, ?, ?, 0.06, ?, ?)")
            .bind(user)
            .bind(perf)
            .bind(mu)
            .bind(rd)
            .bind(nb)
            .bind(last)
            .execute(&mut p)
            .await
            .unwrap();
    }
    sqlx::raw_sql("INSERT INTO player VALUES (2, 'Binh', 1), (3, 'Chi', 1)")
        .execute(&mut p)
        .await
        .unwrap();
    close(p).await;

    let q = LeaderboardQuery {
        perf: 1,
        min_games: 20,
        max_rd: 110.0,
        active_since_ms: 1_000,
        limit: 10,
        scan_cap: LEADERBOARD_SCAN,
    };
    let board = store.reader.leaderboard(&q).await.unwrap();
    let got: Vec<_> = board
        .iter()
        .map(|r| (r.rank, r.user, r.name.as_deref()))
        .collect();
    assert_eq!(
        got,
        vec![
            (1, 2, Some("Binh")),
            (2, 1, None),
            (3, 3, Some("Chi")),
            (4, 8, None)
        ]
    );
    assert_eq!(board[0].rating.nb, 50);

    let top2 = store
        .reader
        .leaderboard(&LeaderboardQuery { limit: 2, ..q })
        .await
        .unwrap();
    assert_eq!(top2.iter().map(|r| r.user).collect::<Vec<_>>(), vec![2, 1]);
    // The scan reads the best four of perf 1 (6, 5, 4, 2) before filtering.
    let capped = store
        .reader
        .leaderboard(&LeaderboardQuery { scan_cap: 4, ..q })
        .await
        .unwrap();
    assert_eq!(capped.iter().map(|r| r.user).collect::<Vec<_>>(), vec![2]);
    let other = store
        .reader
        .leaderboard(&LeaderboardQuery { perf: 2, ..q })
        .await
        .unwrap();
    assert_eq!(other.iter().map(|r| r.user).collect::<Vec<_>>(), vec![7]);
}

#[tokio::test]
async fn season_rows_and_the_season_cursor_follow_commit_order() {
    let (_dir, _cfg, mut store) = open().await;
    assert_eq!(store.reader.season_cursor(T).await.unwrap(), 0);
    let mut challenge = ended(1, 1, 2, Outcome::White, T + 300);
    challenge.header.flags = FLAG_CHALLENGE;
    let mut casual = ended(2, 2, 3, Outcome::Draw, T + 100);
    casual.header.rated = false;
    let early = ended(3, 3, 1, Outcome::Black, T + 50);
    store.writer.write_batch(&[], &[challenge]).await.unwrap();
    store
        .writer
        .write_batch(&[], &[casual, early])
        .await
        .unwrap();

    let rows = store.reader.season_rows(0, 5000).await.unwrap();
    assert_eq!(
        rows[0],
        SeasonRow {
            feed_seq: 1,
            game_id: 1,
            white: 1,
            black: 2,
            perf: 1,
            rated: true,
            flags: FLAG_CHALLENGE,
            plies: 16,
            initial_cs: 18_000,
            increment_cs: 200,
            start_ms: 1_800_000_000_001,
            end_ms: T + 300,
            outcome: Outcome::White,
        }
    );
    assert_eq!(
        rows.iter()
            .map(|r| (r.feed_seq, r.game_id, r.rated, r.outcome))
            .collect::<Vec<_>>(),
        vec![
            (1, 1, true, Outcome::White),
            (2, 2, false, Outcome::Draw),
            (3, 3, true, Outcome::Black),
        ]
    );
    let page = store.reader.season_rows(1, 1).await.unwrap();
    assert_eq!(page.iter().map(|r| r.feed_seq).collect::<Vec<_>>(), vec![2]);

    // Game 1 (seq 1) ended last but committed first: every start before its end begins at 0.
    assert_eq!(store.reader.season_cursor(T + 60).await.unwrap(), 0);
    assert_eq!(store.reader.season_cursor(T + 300).await.unwrap(), 0);
    assert_eq!(store.reader.season_cursor(T + 50).await.unwrap(), 0);
    // After every game's end: the newest sequence.
    assert_eq!(store.reader.season_cursor(T + 301).await.unwrap(), 3);
    store
        .writer
        .write_batch(&[], &[ended(4, 1, 2, Outcome::Draw, T + 500)])
        .await
        .unwrap();
    assert_eq!(store.reader.season_cursor(T + 400).await.unwrap(), 3);
}

/// Measures the season boot read on 200k archived games: the cursor (a covering-index search)
/// and the full replay in pages of `MAX_SEASON_PAGE`. Run by hand, in release:
/// `cargo test --release -p arena-store --test public -- --ignored --nocapture season_replay`.
#[tokio::test]
#[ignore = "a measurement: builds a 200k-game database"]
async fn season_replay_of_200k_archived_games() {
    const GAMES: i64 = 200_000;
    let (_dir, cfg, store) = open().await;
    let mut p = probe(&cfg).await;
    let built = std::time::Instant::now();
    sqlx::raw_sql(sqlx::AssertSqlSafe(format!(
        "BEGIN; \
         WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < {GAMES}) \
         INSERT INTO game(id, white, black, initial_cs, increment_cs, rated, perf, flags, \
           source_id, start_ms, end_ms, status, outcome, plies, rating_state, archive, feed_seq) \
         SELECT i, 1 + i % 5000, 5001 + (i * 7) % 5000, 18000, 0, i % 4 <> 0, 1 + i % 3, 0, 0, \
           {T} + i * 1000 - 300000, {T} + i * 1000 + (i % 7) * 1000, 1, 1 + i % 3, 60, 0, \
           randomblob(400), i FROM n; \
         UPDATE meta SET value = {GAMES} WHERE key = 'feed_seq'; \
         COMMIT;"
    )))
    .execute(&mut p)
    .await
    .unwrap();
    close(p).await;
    println!("built {GAMES} games in {:?}", built.elapsed());

    for (what, start) in [("before every game", T), ("mid-way", T + 100_000_000)] {
        let at = std::time::Instant::now();
        let cursor = store.reader.season_cursor(start).await.unwrap();
        println!("cursor {what}: {cursor} in {:?}", at.elapsed());
    }
    let at = std::time::Instant::now();
    let (mut after, mut rows, mut pages) = (0, 0, 0);
    loop {
        let page = store
            .reader
            .season_rows(after, arena_store::MAX_SEASON_PAGE)
            .await
            .unwrap();
        pages += 1;
        rows += page.len();
        let Some(last) = page.last() else { break };
        after = last.feed_seq;
        if page.len() < arena_store::MAX_SEASON_PAGE as usize {
            break;
        }
    }
    let replay = at.elapsed();
    println!(
        "replay: {rows} rows in {pages} pages in {replay:?} ({:?} per page)",
        replay / pages
    );
    assert_eq!(rows, GAMES as usize);
}
