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
