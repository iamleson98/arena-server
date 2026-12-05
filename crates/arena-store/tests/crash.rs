//! A real crash: a child process (this test binary re-executed) writes batches and is killed
//! with SIGKILL mid-run; the database must open clean and hold every batch it reported.

mod common;

use std::{
    io::{BufRead, BufReader, Write},
    path::Path,
    process::{Command, Stdio},
};

use arena_core::codec::{JournalRec, Outcome};
use arena_store::{Store, StoreConfig, Writer};
use common::{config, count, create, end_rec, ended, moves, probe};

const DIR_VAR: &str = "ARENA_STORE_CRASH_DIR";
const BASE_VAR: &str = "ARENA_STORE_CRASH_BASE";
const GAMES_PER_BATCH: u64 = 20;
/// Games per batch whose `End` and archive row travel in the same transaction.
const ENDED_PER_BATCH: i64 = 10;

fn runtime() -> tokio::runtime::Runtime {
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("runtime")
}

fn game_id(base: u64, batch: u64, k: u64) -> u64 {
    base + batch * 100 + k
}

/// Batch `n`: 20 games, each with Create and three Moves; the even ones also end.
fn batch(base: u64, n: u64) -> (Vec<JournalRec>, Vec<arena_store::EndedGame>) {
    let mut records = Vec::new();
    let mut ended_games = Vec::new();
    for k in 0..GAMES_PER_BATCH {
        let id = game_id(base, n, k);
        records.push(create(id, 1, 2));
        records.extend(moves(id, 1, 3));
        if k % 2 == 0 {
            let end_ms = 1_800_000_100_000 + id;
            records.push(end_rec(id, Outcome::White, end_ms));
            ended_games.push(ended(id, 1, 2, Outcome::White, end_ms));
        }
    }
    (records, ended_games)
}

/// Child: write batches forever, report each committed one on stdout. Does nothing unless the
/// parent set the environment.
#[test]
fn crash_child() {
    let (Ok(dir), Ok(base)) = (std::env::var(DIR_VAR), std::env::var(BASE_VAR)) else {
        return;
    };
    let base: u64 = base.parse().expect("base");
    let cfg = config(Path::new(&dir));
    runtime().block_on(async {
        let mut writer = Writer::open(&cfg).await.expect("child open");
        let stdout = std::io::stdout();
        for n in 1..=u64::MAX {
            let (records, ended_games) = batch(base, n);
            writer
                .write_batch(&records, &ended_games)
                .await
                .expect("child write");
            let mut out = stdout.lock();
            writeln!(out, "C {n}").expect("report");
            out.flush().expect("flush");
        }
    });
}

/// Spawns the child, lets it commit at least `at_least` batches and kills it with SIGKILL.
/// Returns the last batch number it reported.
fn run_and_kill(dir: &Path, base: u64, at_least: u64) -> u64 {
    let mut child = Command::new(std::env::current_exe().expect("exe"))
        .args(["crash_child", "--exact", "--nocapture", "--test-threads=1"])
        .env(DIR_VAR, dir)
        .env(BASE_VAR, base.to_string())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .expect("spawn child");
    let mut lines = BufReader::new(child.stdout.take().expect("stdout")).lines();
    let mut last = 0;
    let mut killed = false;
    while let Some(Ok(line)) = lines.next() {
        if let Some(n) = line.strip_prefix("C ").and_then(|n| n.parse::<u64>().ok()) {
            last = n;
            if n >= at_least && !killed {
                child.kill().expect("kill -9");
                killed = true;
            }
        }
    }
    child.wait().expect("reap");
    assert!(
        killed,
        "child exited before {at_least} batches (last {last})"
    );
    last
}

async fn verify(cfg: &StoreConfig, base: u64, last_reported: u64, batches_before: i64) -> i64 {
    // Opening after the crash replays the WAL.
    let store = Store::open(cfg).await.expect("open after kill -9");
    let mut p = probe(cfg).await;
    let check: String = sqlx::query_scalar("PRAGMA integrity_check")
        .fetch_one(&mut p)
        .await
        .unwrap();
    assert_eq!(check, "ok");

    let in_range = |batch: u64| {
        (
            game_id(base, batch, 0) as i64,
            game_id(base, batch, GAMES_PER_BATCH - 1) as i64,
        )
    };
    // Every reported batch is complete.
    let mut batches = batches_before;
    for n in 1..=last_reported {
        let (lo, hi) = in_range(n);
        let creates = count(
            &mut p,
            &format!(
                "SELECT COUNT(*) FROM journal_0 WHERE kind = 1 AND game_id BETWEEN {lo} AND {hi}"
            ),
        )
        .await;
        let mv = count(
            &mut p,
            &format!(
                "SELECT COUNT(*) FROM journal_0 WHERE kind = 2 AND game_id BETWEEN {lo} AND {hi}"
            ),
        )
        .await;
        let ends = count(
            &mut p,
            &format!(
                "SELECT COUNT(*) FROM journal_0 WHERE kind = 4 AND game_id BETWEEN {lo} AND {hi}"
            ),
        )
        .await;
        let games = count(
            &mut p,
            &format!("SELECT COUNT(*) FROM game WHERE id BETWEEN {lo} AND {hi}"),
        )
        .await;
        assert_eq!(
            (creates, mv, ends, games),
            (
                GAMES_PER_BATCH as i64,
                3 * GAMES_PER_BATCH as i64,
                ENDED_PER_BATCH,
                ENDED_PER_BATCH
            ),
            "reported batch {n} is incomplete"
        );
        batches += 1;
    }
    // The batch in flight at the kill is all or nothing; nothing lies beyond it.
    let next = last_reported + 1;
    let (lo, hi) = in_range(next);
    let creates = count(
        &mut p,
        &format!("SELECT COUNT(*) FROM journal_0 WHERE kind = 1 AND game_id BETWEEN {lo} AND {hi}"),
    )
    .await;
    let mv = count(
        &mut p,
        &format!("SELECT COUNT(*) FROM journal_0 WHERE kind = 2 AND game_id BETWEEN {lo} AND {hi}"),
    )
    .await;
    let ends = count(
        &mut p,
        &format!("SELECT COUNT(*) FROM journal_0 WHERE kind = 4 AND game_id BETWEEN {lo} AND {hi}"),
    )
    .await;
    let games = count(
        &mut p,
        &format!("SELECT COUNT(*) FROM game WHERE id BETWEEN {lo} AND {hi}"),
    )
    .await;
    let whole = (
        GAMES_PER_BATCH as i64,
        3 * GAMES_PER_BATCH as i64,
        ENDED_PER_BATCH,
        ENDED_PER_BATCH,
    );
    assert!(
        (creates, mv, ends, games) == (0, 0, 0, 0) || (creates, mv, ends, games) == whole,
        "in-flight batch is torn: {creates} {mv} {ends} {games}"
    );
    if creates > 0 {
        batches += 1;
    }
    let beyond = game_id(base, next + 1, 0) as i64;
    assert_eq!(
        count(
            &mut p,
            &format!(
                "SELECT COUNT(*) FROM journal_0 WHERE game_id >= {beyond} AND game_id < {}",
                base + 1_000_000
            )
        )
        .await,
        0
    );

    // Archive, ratings and the user list agree: one rating step per archived game.
    let games_total = count(&mut p, "SELECT COUNT(*) FROM game").await;
    assert_eq!(games_total, batches * ENDED_PER_BATCH);
    assert_eq!(
        count(&mut p, "SELECT COUNT(*) FROM user_game").await,
        2 * games_total
    );
    for user in [1, 2] {
        assert_eq!(
            count(
                &mut p,
                &format!("SELECT nb FROM rating WHERE user_id = {user} AND perf = 1")
            )
            .await,
            games_total
        );
    }
    // Recovery sees the live half of every batch and nothing else.
    let rec = store.reader.recover().await.expect("recover");
    assert_eq!(
        rec.games.len() as i64,
        batches * (GAMES_PER_BATCH as i64 - ENDED_PER_BATCH)
    );
    assert!(rec.needs_archive.is_empty());
    assert_eq!(rec.stats.bad_rows, 0);
    batches
}

#[test]
fn kill_nine_mid_run_loses_nothing_that_was_reported() {
    let dir = tempfile::tempdir().expect("tempdir");
    let cfg = config(dir.path());
    let mut batches = 0;
    for (cycle, at_least) in [(1u64, 150u64), (2, 190), (3, 120)] {
        let base = cycle * 1_000_000;
        let last = run_and_kill(dir.path(), base, at_least);
        eprintln!("cycle {cycle}: killed after {last} reported batches");
        batches = runtime().block_on(verify(&cfg, base, last, batches));
    }
}
