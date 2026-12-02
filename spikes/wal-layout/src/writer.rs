//! The journal writer: drain the swap buffers, commit one transaction per drain.

use std::{
    sync::{Arc, atomic::Ordering},
    time::{Duration, Instant},
};

use cpu_time::ThreadTime;

use crate::{
    Res,
    args::{Config, TxMode},
    conn::{Conn, WalFrames},
    layout::{Layout, archive_games},
    shard::{Kind, Lane, Rec, Shared},
};

/// A BEGIN CONCURRENT batch that keeps hitting conflicts is a livelock, not a measurement.
const MAX_RETRIES: u64 = 200;

pub struct Commit {
    pub at: Instant,
    /// Wall time of the whole transaction (BEGIN to COMMIT returned), retries included.
    pub latency: Duration,
    /// Age of the oldest record of the batch when its commit returned.
    pub age: Duration,
    pub records: usize,
    pub moves: usize,
    pub frames_after: u64,
}

pub struct RotationStat {
    pub at: Instant,
    pub dur: Duration,
    pub rows: usize,
}

#[derive(Default)]
pub struct WriterReport {
    pub commits: Vec<Commit>,
    pub rotations: Vec<RotationStat>,
    pub retries: u64,
    pub cpu: Duration,
    /// Last rotation epoch the writer wrote to.
    pub last_epoch: u32,
}

pub async fn run<C: Conn, L: Layout>(
    mut conn: C,
    mut layout: L,
    lane: &Lane,
    shared: &Shared,
    cfg: &Config,
    frames: &Arc<WalFrames>,
) -> Res<WriterReport> {
    let cpu_start = ThreadTime::now();
    let mut report = WriterReport::default();
    let mut batch: Vec<Rec> = Vec::new();
    let mut last_drain = Instant::now();
    loop {
        lane.wait_for_work(last_drain, &shared.stop);
        last_drain = Instant::now();
        batch.clear();
        lane.drain(&mut batch);
        if batch.is_empty() {
            if shared.stop.load(Ordering::Acquire) && lane.is_empty() {
                break;
            }
            continue;
        }
        let oldest = batch
            .iter()
            .map(|r| r.born)
            .min()
            .expect("batch is not empty");
        let started = Instant::now();
        for rotation in layout.rotate(&mut conn, &mut batch).await? {
            report.rotations.push(RotationStat {
                at: Instant::now(),
                dur: rotation.dur,
                rows: rotation.rows,
            });
        }
        report.retries += commit_with_retries(&mut conn, &mut layout, &batch, cfg).await?;
        let at = Instant::now();
        report.commits.push(Commit {
            at,
            latency: at - started,
            age: at - oldest,
            records: batch.len(),
            moves: batch.iter().filter(|r| r.kind == Kind::Move).count(),
            frames_after: frames.total(),
        });
    }
    report.cpu = cpu_start.elapsed();
    report.last_epoch = layout.epoch();
    Ok(report)
}

/// One transaction for the batch. Under BEGIN CONCURRENT a busy snapshot rolls back and retries.
async fn commit_with_retries<C: Conn, L: Layout>(
    conn: &mut C,
    layout: &mut L,
    batch: &[Rec],
    cfg: &Config,
) -> Res<u64> {
    let mut retries = 0;
    loop {
        let attempt = async {
            conn.exec_batch(cfg.mode.begin_sql()).await?;
            layout.write(conn, batch).await?;
            if cfg.archive {
                archive_games(conn, batch).await?;
            }
            conn.exec_batch("COMMIT").await
        }
        .await;
        match attempt {
            Ok(()) => return Ok(retries),
            Err(e) if cfg.mode == TxMode::Concurrent && C::is_busy(&e) && retries < MAX_RETRIES => {
                let _ = conn.exec_batch("ROLLBACK").await;
                retries += 1;
            }
            Err(e) => return Err(e),
        }
    }
}
