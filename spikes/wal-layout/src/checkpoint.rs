//! The checkpoint connection: PASSIVE every second, TRUNCATE when the WAL passes 64 MB.

use std::{
    path::Path,
    sync::atomic::{AtomicBool, Ordering},
    thread,
    time::{Duration, Instant},
};

use cpu_time::ThreadTime;
use rusqlite::Connection;

use crate::Res;

const SAMPLE_EVERY: Duration = Duration::from_millis(100);
const PASSIVE_EVERY: Duration = Duration::from_secs(1);

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum CheckpointKind {
    Passive,
    Truncate,
}

pub struct CheckpointEvent {
    pub at: Instant,
    pub kind: CheckpointKind,
    pub dur: Duration,
    /// SQLITE_BUSY: the checkpoint could not finish.
    pub busy: bool,
}

pub struct CheckpointReport {
    pub events: Vec<CheckpointEvent>,
    /// WAL file size every 100 ms.
    pub wal_sizes: Vec<(Instant, u64)>,
    pub cpu: Duration,
}

pub fn run(db: &Path, done: &AtomicBool, truncate_mb: u64) -> Res<CheckpointReport> {
    let cpu_start = ThreadTime::now();
    let conn = Connection::open(db)?;
    conn.execute_batch("PRAGMA busy_timeout=5000;")?;
    let wal = format!("{}-wal", db.display());
    let mut report = CheckpointReport {
        events: Vec::new(),
        wal_sizes: Vec::new(),
        cpu: Duration::ZERO,
    };
    let mut next_passive = Instant::now() + PASSIVE_EVERY;
    while !done.load(Ordering::Acquire) {
        thread::sleep(SAMPLE_EVERY);
        let size = std::fs::metadata(&wal).map_or(0, |m| m.len());
        report.wal_sizes.push((Instant::now(), size));
        if truncate_mb > 0 && size > truncate_mb << 20 {
            report
                .events
                .push(checkpoint(&conn, CheckpointKind::Truncate)?);
        } else if Instant::now() >= next_passive {
            report
                .events
                .push(checkpoint(&conn, CheckpointKind::Passive)?);
            next_passive += PASSIVE_EVERY;
        }
    }
    report.cpu = cpu_start.elapsed();
    Ok(report)
}

fn checkpoint(conn: &Connection, kind: CheckpointKind) -> Res<CheckpointEvent> {
    let sql = match kind {
        CheckpointKind::Passive => "PRAGMA wal_checkpoint(PASSIVE)",
        CheckpointKind::Truncate => "PRAGMA wal_checkpoint(TRUNCATE)",
    };
    let started = Instant::now();
    let busy: i64 = conn.query_row(sql, [], |row| row.get(0))?;
    Ok(CheckpointEvent {
        at: Instant::now(),
        kind,
        dur: started.elapsed(),
        busy: busy != 0,
    })
}
