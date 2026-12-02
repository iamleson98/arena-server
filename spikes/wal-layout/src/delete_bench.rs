//! `DELETE FROM journal_old` (no WHERE) on a table of N rows: how long the writer is blocked.

use std::{
    sync::Arc,
    time::{Duration, Instant},
};

use rusqlite::Connection;

use crate::{
    Res,
    args::Args,
    conn::{Conn, RusqliteConn, Val, WalFrames},
    layout::db_path,
    stats::{Results, ms},
};

const BATCH: usize = 256;
const SNAPSHOT_EVERY: usize = 20;

pub fn execute(args: &Args) -> Res<()> {
    let rows = args.get("rows", 1_000_000usize)?;
    let dir = std::path::PathBuf::from(args.text("dir", "target-wal/data"));
    std::fs::create_dir_all(&dir)?;
    let path = db_path(&dir);
    for suffix in ["", "-wal", "-shm"] {
        let _ = std::fs::remove_file(format!("{}{suffix}", path.display()));
    }
    let setup = Connection::open(&path)?;
    setup.execute_batch(
        "PRAGMA page_size=4096; PRAGMA journal_mode=WAL;
         CREATE TABLE journal_0(seq INTEGER PRIMARY KEY, game_id INTEGER NOT NULL, kind INTEGER NOT NULL,
             ply INTEGER NOT NULL, payload BLOB NOT NULL);",
    )?;
    drop(setup);

    let frames = Arc::new(WalFrames::default());
    let runtime = tokio::runtime::Builder::new_current_thread().build()?;
    let mut out = Results::default();
    out.add("bench", "delete");
    out.add("rows", rows);
    runtime.block_on(async {
        let mut conn = RusqliteConn::open(&path, frames.clone())?;
        let first_fill = fill(&mut conn, rows).await?;
        checkpoint_truncate(&path)?;
        let size_mb = std::fs::metadata(&path)?.len() >> 20;

        let before = frames.total();
        conn.exec_batch("BEGIN IMMEDIATE").await?;
        let started = Instant::now();
        let deleted = conn.execute("DELETE FROM journal_0", &[]).await?;
        let statement = started.elapsed();
        conn.exec_batch("COMMIT").await?;
        let total = started.elapsed();
        let delete_frames = frames.total() - before;
        let second_fill = fill(&mut conn, rows).await?;

        out.add("table_mb", size_mb);
        out.add("deleted_rows", deleted);
        out.add("delete_statement_ms", ms(statement));
        out.add("delete_total_ms", ms(total));
        out.add("delete_wal_frames", delete_frames);
        out.add("fill_first_ms", ms(first_fill));
        out.add("fill_after_delete_ms", ms(second_fill));
        Res::Ok(())
    })?;
    out.print();
    for suffix in ["", "-wal", "-shm"] {
        let _ = std::fs::remove_file(format!("{}{suffix}", path.display()));
    }
    Ok(())
}

fn checkpoint_truncate(path: &std::path::Path) -> Res<()> {
    let conn = Connection::open(path)?;
    conn.query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |_| Ok(()))?;
    Ok(())
}

/// Insert `rows` journal rows (mostly 12-byte Moves, one Snapshot in twenty) in 256-row inserts,
/// one transaction per 2048 rows like the writer.
async fn fill(conn: &mut RusqliteConn, rows: usize) -> Res<Duration> {
    let sql = format!(
        "INSERT INTO journal_0(game_id, kind, ply, payload) VALUES {}",
        vec!["(?,?,?,?)"; BATCH].join(",")
    );
    let move_payload = [7u8; 12];
    let snapshot_payload = [9u8; 150];
    let started = Instant::now();
    let mut written = 0;
    while written < rows {
        conn.exec_batch("BEGIN IMMEDIATE").await?;
        for _ in 0..8 {
            let params: Vec<Val> = (0..BATCH)
                .flat_map(|i| {
                    let seq = written + i;
                    let (kind, payload) = if seq % SNAPSHOT_EVERY == 0 {
                        (2, &snapshot_payload[..])
                    } else {
                        (1, &move_payload[..])
                    };
                    [
                        Val::Int((seq % 15_000) as i64 * 7_919),
                        Val::Int(kind),
                        Val::Int((seq % 120) as i64),
                        Val::Blob(payload),
                    ]
                })
                .collect();
            conn.execute(&sql, &params).await?;
            written += BATCH;
        }
        conn.exec_batch("COMMIT").await?;
    }
    Ok(started.elapsed())
}
