//! Throughput smoke test: prints records per second, asserts only that every row arrived.
//! Run `cargo test -p arena-store --release --test throughput -- --nocapture` for a number
//! that means something; slice 8 reuses this loop for its load runs.

mod common;

use std::time::Instant;

use arena_core::codec::{JournalRec, Outcome};
use arena_store::Store;
use common::{config, create, end_rec, ended, mv};

const GAMES_IN_PLAY: u64 = 2000;
const MOVES_PER_GAME: u32 = 70;
const BATCH_MOVES: usize = 500;
const TOTAL_GAMES: u64 = 1500;

#[tokio::test]
async fn throughput_smoke() {
    let dir = tempfile::tempdir().unwrap();
    let mut store = Store::open(&config(dir.path())).await.unwrap();

    let started = Instant::now();
    let (mut records, mut ends, mut batches) = (0usize, 0usize, 0usize);
    let mut batch: Vec<JournalRec> = Vec::with_capacity(BATCH_MOVES + 8);
    let mut ended_batch = Vec::new();
    for id in 1..=TOTAL_GAMES {
        let (white, black) = (id % GAMES_IN_PLAY * 2 + 1, id % GAMES_IN_PLAY * 2 + 2);
        batch.push(create(id, white, black));
        for ply in 1..=MOVES_PER_GAME {
            batch.push(mv(id, ply, 0x0f1f));
        }
        let end_ms = 1_800_000_100_000 + id;
        batch.push(end_rec(id, Outcome::White, end_ms));
        ended_batch.push(ended(id, white, black, Outcome::White, end_ms));
        if batch.len() >= BATCH_MOVES {
            let info = store
                .writer
                .write_batch(&batch, &ended_batch)
                .await
                .unwrap();
            records += info.records;
            ends += info.archived;
            batches += 1;
            batch.clear();
            ended_batch.clear();
        }
    }
    let info = store
        .writer
        .write_batch(&batch, &ended_batch)
        .await
        .unwrap();
    records += info.records;
    ends += info.archived;
    batches += 1;
    let secs = started.elapsed().as_secs_f64();
    eprintln!(
        "throughput: {records} records and {ends} game ends in {batches} batches, {secs:.2} s = {:.0} records/s, {:.0} ends/s ({})",
        records as f64 / secs,
        ends as f64 / secs,
        if cfg!(debug_assertions) {
            "debug build"
        } else {
            "release build"
        },
    );
    assert_eq!(ends as u64, TOTAL_GAMES);
    assert_eq!(
        records as u64,
        TOTAL_GAMES * (u64::from(MOVES_PER_GAME) + 2)
    );
}

const FEED_GAMES: u64 = 2000;
const FEED_PLIES: u32 = 80;
const FEED_ROUNDS: u32 = 20;

/// The read time of a full feed page with moves (`/api/v1/feed?moves=1`) against the summary
/// page, over a store of [`FEED_GAMES`] games of [`FEED_PLIES`] plies each. Run
/// `cargo test -p arena-store --release --test throughput -- --ignored --nocapture`; the
/// figure is recorded in `docs/CAPACITY.md`.
#[tokio::test]
#[ignore = "timing; run by hand in release"]
async fn feed_page_with_moves_read_time() {
    let dir = tempfile::tempdir().unwrap();
    let mut store = Store::open(&config(dir.path())).await.unwrap();
    let games: Vec<_> = (1..=FEED_GAMES)
        .map(|id| {
            let mut game = ended(
                id,
                id * 2 + 1,
                id * 2 + 2,
                Outcome::Draw,
                1_800_000_100_000 + id,
            );
            game.moves = vec![0x0f1f; FEED_PLIES as usize];
            game.clk_cs = (1..=FEED_PLIES).map(|p| 30_000 - p * 37).collect();
            game
        })
        .collect();
    for chunk in games.chunks(200) {
        store.writer.write_batch(&[], chunk).await.unwrap();
    }
    let page = arena_store::MAX_PAGE;
    let pages = FEED_GAMES / u64::from(page);
    let mut full = std::time::Duration::ZERO;
    let mut summary = std::time::Duration::ZERO;
    for round in 0..FEED_ROUNDS {
        let after = u64::from(round) % pages * u64::from(page);
        let started = Instant::now();
        let items = store.reader.feed_games(after, page).await.unwrap();
        full += started.elapsed();
        assert_eq!(items.len(), page as usize);
        assert!(items.iter().all(|g| g.moves.len() == FEED_PLIES as usize));
        let started = Instant::now();
        let items = store.reader.feed(after, page).await.unwrap();
        summary += started.elapsed();
        assert_eq!(items.len(), page as usize);
    }
    let ms = |d: std::time::Duration| d.as_secs_f64() * 1000.0 / f64::from(FEED_ROUNDS);
    eprintln!(
        "feed page of {page} games x {FEED_PLIES} plies: moves=1 {:.2} ms, summaries {:.2} ms ({})",
        ms(full),
        ms(summary),
        if cfg!(debug_assertions) {
            "debug build"
        } else {
            "release build"
        },
    );
}
