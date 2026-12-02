//! One measured run: producer, writers, checkpointer, then recovery.

use std::{
    sync::{Arc, atomic::AtomicBool},
    thread,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use cpu_time::ProcessTime;

use crate::{
    Res,
    args::{Api, Config, LayoutKind},
    checkpoint::{self, CheckpointKind},
    conn::{Conn, RusqliteConn, SqlxConn, WalFrames},
    layout::{self, LiveMoves, Rotating, db_path},
    recovery,
    shard::Shared,
    stats::{Dist, Results as Out, ms},
    workload::{IdGen, Producer, Rng, initial_games},
    writer::{self, Commit, WriterReport},
};

/// Bytes of one WAL frame: a 4096-byte page plus the 24-byte frame header.
const FRAME_BYTES: u64 = 4096 + 24;

pub fn execute(cfg: &Config) -> Res<()> {
    let mut rng = Rng::new(cfg.seed);
    let mut ids = IdGen::new(cfg.layout);
    let games = initial_games(cfg, &mut ids, &mut rng);
    layout::create_database(cfg, &games)?;

    let shared = Shared::new(cfg.writers);
    let frames = Arc::new(WalFrames::default());
    let db = db_path(&cfg.dir);
    let done = AtomicBool::new(false);
    let start_unix_ms = SystemTime::now().duration_since(UNIX_EPOCH)?.as_millis() as i64;
    let process_cpu = ProcessTime::now();
    let t0 = Instant::now() + Duration::from_millis(500);

    let (producer, writers, ckpt) = thread::scope(|scope| {
        let ckpt = scope.spawn(|| checkpoint::run(&db, &done, cfg.truncate_mb));
        let writers: Vec<_> = (0..cfg.writers)
            .map(|w| {
                let (shared, frames, db) = (&shared, &frames, &db);
                scope.spawn(move || writer_thread(cfg, shared, frames, w, db))
            })
            .collect();
        let producer = Producer::new(cfg, &shared, games, ids, rng, start_unix_ms);
        let producer = scope.spawn(move || producer.run(t0));
        let producer = producer.join().expect("producer thread");
        shared.stop();
        let writers: Vec<Res<WriterReport>> = writers
            .into_iter()
            .map(|w| w.join().expect("writer thread"))
            .collect();
        done.store(true, std::sync::atomic::Ordering::Release);
        (producer, writers, ckpt.join().expect("checkpoint thread"))
    });
    let process_cpu = process_cpu.elapsed();
    let ckpt = ckpt?;
    let writers = writers.into_iter().collect::<Res<Vec<_>>>()?;

    let from = t0 + Duration::from_secs(cfg.warmup_secs);
    let to = t0 + Duration::from_secs(cfg.run_secs());
    let mut out = Out::default();
    describe(cfg, &mut out);

    let mut commits: Vec<&Commit> = writers.iter().flat_map(|w| &w.commits).collect();
    commits.sort_by_key(|c| c.at);
    let in_window: Vec<&Commit> = commits
        .iter()
        .copied()
        .filter(|c| c.at >= from && c.at <= to)
        .collect();
    let window_secs = (to - from).as_secs_f64();
    let records: usize = in_window.iter().map(|c| c.records).sum();
    let moves: usize = in_window.iter().map(|c| c.moves).sum();
    out.add("offered_moves_s", cfg.rate);
    out.add("offered_records_s", producer.records() / cfg.run_secs());
    out.add("achieved_records_s", (records as f64 / window_secs) as u64);
    out.add("achieved_moves_s", (moves as f64 / window_secs) as u64);
    out.add("commits", in_window.len());
    out.add("records_per_commit", records / in_window.len().max(1));
    out.add(
        "max_batch",
        in_window.iter().map(|c| c.records).max().unwrap_or(0),
    );
    out.add_dist(
        "commit",
        Dist::of(in_window.iter().map(|c| c.latency).collect()),
    );
    out.add_dist(
        "journal_age",
        Dist::of(in_window.iter().map(|c| c.age).collect()),
    );
    out.add(
        "commits_over_100ms",
        in_window
            .iter()
            .filter(|c| c.latency > Duration::from_millis(100))
            .count(),
    );
    out.add(
        "busy_retries",
        writers.iter().map(|w| w.retries).sum::<u64>(),
    );

    if cfg.api == Api::Rusqlite {
        let before = commits
            .iter()
            .rev()
            .find(|c| c.at < from)
            .map_or(0, |c| c.frames_after);
        let appended = in_window.last().map_or(0, |c| c.frames_after) - before;
        out.add(
            "frames_per_commit",
            appended / in_window.len().max(1) as u64,
        );
        out.add(
            "wal_bytes_per_1k_moves",
            appended * FRAME_BYTES * 1000 / moves.max(1) as u64,
        );
    }

    checkpoint_stats(&ckpt, from, to, &mut out);
    let rotations: Vec<_> = writers
        .iter()
        .flat_map(|w| &w.rotations)
        .filter(|r| r.at >= from && r.at <= to)
        .collect();
    out.add("rotations", rotations.len());
    out.add_dist(
        "rotation_delete",
        Dist::of(rotations.iter().map(|r| r.dur).collect()),
    );
    out.add(
        "rotation_rows_max",
        rotations.iter().map(|r| r.rows).max().unwrap_or(0),
    );

    let writer_cpu: Duration = writers.iter().map(|w| w.cpu).sum();
    let run_secs = cfg.run_secs() as f64;
    out.add(
        "cpu_writer_thread_cores",
        format!("{:.2}", writer_cpu.as_secs_f64() / run_secs),
    );
    out.add(
        "cpu_writer_path_cores",
        format!(
            "{:.2}",
            (process_cpu - producer.cpu - ckpt.cpu).as_secs_f64() / run_secs
        ),
    );
    out.add(
        "cpu_producer_cores",
        format!("{:.2}", producer.cpu.as_secs_f64() / run_secs),
    );
    out.add(
        "cpu_checkpoint_cores",
        format!("{:.2}", ckpt.cpu.as_secs_f64() / run_secs),
    );
    let size = |suffix: &str| {
        std::fs::metadata(format!("{}{suffix}", db.display())).map_or(0, |m| m.len() >> 20)
    };
    out.add("db_mb", size(""));
    out.add("wal_end_mb", size("-wal"));

    let recovery = recovery::recover(
        cfg,
        &writers.iter().map(|w| w.last_epoch).collect::<Vec<_>>(),
    )?;
    out.add("recovery_ms", ms(recovery.dur));
    out.add("recovery_rows", recovery.rows);
    out.add("recovered_games", recovery.games);
    out.print();

    for suffix in ["", "-wal", "-shm"] {
        let _ = std::fs::remove_file(format!("{}{suffix}", db.display()));
    }
    Ok(())
}

fn describe(cfg: &Config, out: &mut Out) {
    out.add(
        "layout",
        if cfg.layout == LayoutKind::Rotating {
            "A"
        } else {
            "B"
        },
    );
    out.add(
        "api",
        if cfg.api == Api::Rusqlite {
            "rusqlite"
        } else {
            "sqlx"
        },
    );
    out.add("mode", format!("{:?}", cfg.mode).to_lowercase());
    out.add("writers", cfg.writers);
    out.add("per_writer_tables", cfg.per_writer_tables);
    out.add("games", cfg.games);
    out.add("archive", cfg.archive);
    out.add("truncate_mb", cfg.truncate_mb);
    out.add("epoch_s", cfg.epoch_secs);
    out.add("measure_s", cfg.measure_secs);
}

fn checkpoint_stats(
    ckpt: &checkpoint::CheckpointReport,
    from: Instant,
    to: Instant,
    out: &mut Out,
) {
    let events = |kind: CheckpointKind| -> Vec<&checkpoint::CheckpointEvent> {
        ckpt.events
            .iter()
            .filter(|e| e.kind == kind && e.at >= from && e.at <= to)
            .collect()
    };
    for (name, kind) in [
        ("ckpt_passive", CheckpointKind::Passive),
        ("ckpt_truncate", CheckpointKind::Truncate),
    ] {
        let list = events(kind);
        out.add(&format!("{name}_n"), list.len());
        out.add(
            &format!("{name}_busy"),
            list.iter().filter(|e| e.busy).count(),
        );
        out.add_dist(name, Dist::of(list.iter().map(|e| e.dur).collect()));
    }
    let wal_max = ckpt
        .wal_sizes
        .iter()
        .filter(|(at, _)| *at >= from && *at <= to)
        .map(|&(_, s)| s)
        .max()
        .unwrap_or(0);
    out.add("wal_max_mb", wal_max >> 20);
}

fn writer_thread(
    cfg: &Config,
    shared: &Shared,
    frames: &Arc<WalFrames>,
    writer: usize,
    db: &std::path::Path,
) -> Res<WriterReport> {
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_time()
        .build()?;
    runtime.block_on(async {
        match cfg.api {
            Api::Rusqlite => {
                drive(
                    RusqliteConn::open(db, frames.clone())?,
                    cfg,
                    shared,
                    frames,
                    writer,
                )
                .await
            }
            Api::Sqlx => drive(SqlxConn::open(db).await?, cfg, shared, frames, writer).await,
        }
    })
}

async fn drive<C: Conn>(
    conn: C,
    cfg: &Config,
    shared: &Shared,
    frames: &Arc<WalFrames>,
    writer: usize,
) -> Res<WriterReport> {
    let lane = shared.lane(writer);
    match cfg.layout {
        LayoutKind::Rotating => {
            writer::run(conn, Rotating::new(cfg, writer), lane, shared, cfg, frames).await
        }
        LayoutKind::LiveMove => {
            writer::run(conn, LiveMoves::default(), lane, shared, cfg, frames).await
        }
    }
}
