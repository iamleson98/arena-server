//! The checkpoint connection: PASSIVE every second, TRUNCATE when the WAL passes the limit
//! (D-19: PASSIVE alone lets the WAL grow to gigabytes).

use std::{
    path::PathBuf,
    sync::{
        Arc,
        atomic::{AtomicU64, Ordering},
    },
};

use sqlx::{ConnectOptions, Row, SqliteConnection};
use tokio::{sync::oneshot, task::JoinHandle, time::Instant};

use crate::{config::CheckpointConfig, config::StoreConfig, conn, error::StoreError};

const PASSIVE: &str = "PRAGMA wal_checkpoint(PASSIVE)";
const TRUNCATE: &str = "PRAGMA wal_checkpoint(TRUNCATE)";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CheckpointKind {
    Passive,
    Truncate,
}

/// Counters and the last sampled WAL size, readable from any thread.
#[derive(Debug, Default)]
pub struct CheckpointStats {
    passive: AtomicU64,
    truncate: AtomicU64,
    /// Checkpoints that reported SQLITE_BUSY (a reader or the writer blocked them).
    busy: AtomicU64,
    failures: AtomicU64,
    wal_bytes: AtomicU64,
    peak_wal_bytes: AtomicU64,
}

impl CheckpointStats {
    pub fn passive(&self) -> u64 {
        self.passive.load(Ordering::Relaxed)
    }

    pub fn truncate(&self) -> u64 {
        self.truncate.load(Ordering::Relaxed)
    }

    pub fn busy(&self) -> u64 {
        self.busy.load(Ordering::Relaxed)
    }

    pub fn failures(&self) -> u64 {
        self.failures.load(Ordering::Relaxed)
    }

    /// WAL file size at the last sample.
    pub fn wal_bytes(&self) -> u64 {
        self.wal_bytes.load(Ordering::Relaxed)
    }

    /// Largest WAL size sampled so far.
    pub fn peak_wal_bytes(&self) -> u64 {
        self.peak_wal_bytes.load(Ordering::Relaxed)
    }
}

pub struct Checkpointer {
    conn: SqliteConnection,
    wal_path: PathBuf,
    cfg: CheckpointConfig,
    stats: Arc<CheckpointStats>,
}

impl Checkpointer {
    pub async fn open(cfg: &StoreConfig) -> Result<Self, StoreError> {
        let mut wal_path = cfg.path.clone().into_os_string();
        wal_path.push("-wal");
        Ok(Self {
            conn: conn::checkpointer(cfg).connect().await?,
            wal_path: wal_path.into(),
            cfg: cfg.checkpoint.clone(),
            stats: Arc::default(),
        })
    }

    pub fn stats(&self) -> Arc<CheckpointStats> {
        Arc::clone(&self.stats)
    }

    /// Samples the WAL size; runs TRUNCATE when it is over the limit, else PASSIVE when
    /// `passive_due`. Returns what ran.
    pub async fn tick(&mut self, passive_due: bool) -> Result<Option<CheckpointKind>, StoreError> {
        let size = tokio::fs::metadata(&self.wal_path)
            .await
            .map_or(0, |m| m.len());
        self.stats.wal_bytes.store(size, Ordering::Relaxed);
        self.stats.peak_wal_bytes.fetch_max(size, Ordering::Relaxed);
        let kind = if size > self.cfg.truncate_above_bytes {
            CheckpointKind::Truncate
        } else if passive_due {
            CheckpointKind::Passive
        } else {
            return Ok(None);
        };
        let (sql, counter) = match kind {
            CheckpointKind::Passive => (PASSIVE, &self.stats.passive),
            CheckpointKind::Truncate => (TRUNCATE, &self.stats.truncate),
        };
        let row = sqlx::query(sql).fetch_one(&mut self.conn).await?;
        counter.fetch_add(1, Ordering::Relaxed);
        if row.try_get::<i64, _>(0)? != 0 {
            self.stats.busy.fetch_add(1, Ordering::Relaxed);
        }
        Ok(Some(kind))
    }

    /// Runs [`tick`](Self::tick) on a timer until [`CheckpointHandle::shutdown`]. A failed
    /// checkpoint is counted and logged, never fatal.
    pub fn spawn(mut self) -> CheckpointHandle {
        let stats = self.stats();
        let (stop, mut stopped) = oneshot::channel();
        let join = tokio::spawn(async move {
            let mut next_passive = Instant::now() + self.cfg.passive_every;
            let mut timer = tokio::time::interval(self.cfg.sample_every);
            timer.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            loop {
                tokio::select! {
                    _ = &mut stopped => break,
                    _ = timer.tick() => {}
                }
                let now = Instant::now();
                let passive_due = now >= next_passive;
                if passive_due {
                    next_passive = now + self.cfg.passive_every;
                }
                if let Err(error) = self.tick(passive_due).await {
                    self.stats.failures.fetch_add(1, Ordering::Relaxed);
                    tracing::warn!(%error, "wal checkpoint failed");
                }
            }
        });
        CheckpointHandle {
            stats,
            stop: Some(stop),
            join,
        }
    }
}

pub struct CheckpointHandle {
    stats: Arc<CheckpointStats>,
    stop: Option<oneshot::Sender<()>>,
    join: JoinHandle<()>,
}

impl CheckpointHandle {
    pub fn stats(&self) -> &Arc<CheckpointStats> {
        &self.stats
    }

    /// Stops the task and waits for it.
    pub async fn shutdown(mut self) {
        if let Some(stop) = self.stop.take() {
            let _ = stop.send(());
        }
        let _ = self.join.await;
    }
}
