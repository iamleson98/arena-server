//! Periodic online backups into a directory on this box (`docs/RUNBOOK.md`).
//!
//! The server holds the database's single-instance lock, so a backup cannot be a second process
//! opening the file: the server makes the copy itself, on a timer, with `VACUUM INTO` on a
//! dedicated read-only connection (`Reader::backup_to`) while TRUNCATE checkpoints are paused.
//! Writes continue. Each copy is written under a `.partial` name and renamed when complete, and
//! only the newest `keep` copies stay. Getting them off the box is the owner's `rclone` cron.

use std::io;
use std::os::unix::fs::DirBuilderExt;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::Ordering;
use std::time::Duration;

use arena_store::{CheckpointHandle, Reader, StoreError};
use tokio::sync::oneshot;
use tokio::task::JoinHandle;
use tokio::time::sleep;

use crate::store_metrics::StoreMetrics;
use crate::supervisor::CoreGuard;

const PREFIX: &str = "arena-";
const SUFFIX: &str = ".db";
const PARTIAL: &str = ".partial";

pub struct BackupHandle {
    stop: Option<oneshot::Sender<()>>,
    join: JoinHandle<()>,
}

impl BackupHandle {
    /// Stops the timer; a copy in progress finishes first.
    pub async fn stop(mut self) {
        if let Some(stop) = self.stop.take() {
            let _ = stop.send(());
        }
        let _ = self.join.await;
    }
}

pub struct BackupParams {
    pub dir: PathBuf,
    pub interval: Duration,
    pub keep: usize,
}

/// Creates the directory (0700) and starts the timer. The first copy is made after one interval.
pub fn spawn(
    params: BackupParams,
    reader: Arc<Reader>,
    checkpoint: Arc<CheckpointHandle>,
    metrics: Arc<StoreMetrics>,
    guard: CoreGuard,
) -> io::Result<BackupHandle> {
    std::fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(&params.dir)?;
    let (stop, mut stopped) = oneshot::channel();
    let join = tokio::spawn(async move {
        let _guard = guard;
        loop {
            tokio::select! {
                () = sleep(params.interval) => {}
                _ = &mut stopped => return,
            }
            match backup_once(&reader, &checkpoint, &params.dir, params.keep).await {
                Ok(path) => {
                    metrics.backups_total.fetch_add(1, Ordering::Relaxed);
                    metrics
                        .backup_last_unix_s
                        .store(crate::conn::unix_ms() / 1000, Ordering::Relaxed);
                    tracing::info!(file = %path.display(), "backup written");
                }
                Err(error) => {
                    metrics
                        .backup_failures_total
                        .fetch_add(1, Ordering::Relaxed);
                    tracing::error!(%error, "backup failed");
                }
            }
        }
    });
    Ok(BackupHandle {
        stop: Some(stop),
        join,
    })
}

#[derive(Debug, thiserror::Error)]
enum BackupError {
    #[error(transparent)]
    Store(#[from] StoreError),
    #[error(transparent)]
    Io(#[from] io::Error),
    #[error("the file task failed")]
    Join,
}

/// One backup now; returns the finished file.
async fn backup_once(
    reader: &Reader,
    checkpoint: &CheckpointHandle,
    dir: &Path,
    keep: usize,
) -> Result<PathBuf, BackupError> {
    let name = file_name(crate::conn::unix_ms() / 1000);
    let final_path = dir.join(&name);
    let partial = dir.join(format!("{name}{PARTIAL}"));
    let owned = dir.to_owned();
    tokio::task::spawn_blocking(move || remove_partials(&owned))
        .await
        .map_err(|_| BackupError::Join)??;
    {
        let pause = checkpoint.pause_truncate();
        reader.backup_to(&partial, &pause).await?;
    }
    let (from, to, owned) = (partial, final_path.clone(), dir.to_owned());
    tokio::task::spawn_blocking(move || {
        std::fs::rename(from, to)?;
        prune(&owned, keep)
    })
    .await
    .map_err(|_| BackupError::Join)??;
    Ok(final_path)
}

fn is_backup(name: &str) -> bool {
    name.starts_with(PREFIX) && name.ends_with(SUFFIX)
}

fn remove_partials(dir: &Path) -> io::Result<()> {
    for entry in std::fs::read_dir(dir)? {
        let entry = entry?;
        if entry.file_name().to_string_lossy().ends_with(PARTIAL) {
            let _ = std::fs::remove_file(entry.path());
        }
    }
    Ok(())
}

/// Deletes all but the newest `keep` backups (names sort by time).
fn prune(dir: &Path, keep: usize) -> io::Result<()> {
    let mut names: Vec<String> = std::fs::read_dir(dir)?
        .filter_map(|e| e.ok()?.file_name().into_string().ok())
        .filter(|n| is_backup(n))
        .collect();
    names.sort_unstable();
    let excess = names.len().saturating_sub(keep);
    for name in names.into_iter().take(excess) {
        std::fs::remove_file(dir.join(name))?;
    }
    Ok(())
}

/// `arena-YYYYMMDD-HHMMSS.db`, UTC.
fn file_name(unix_secs: u64) -> String {
    let days = i64::try_from(unix_secs / 86_400).unwrap_or(0);
    let rem = unix_secs % 86_400;
    // Civil date from days since 1970-01-01 (Howard Hinnant's algorithm).
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + i64::from(month <= 2);
    format!(
        "{PREFIX}{year:04}{month:02}{day:02}-{:02}{:02}{:02}{SUFFIX}",
        rem / 3_600,
        rem % 3_600 / 60,
        rem % 60
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_are_utc_timestamps() {
        assert_eq!(file_name(0), "arena-19700101-000000.db");
        assert_eq!(file_name(951_782_400 + 86_399), "arena-20000229-235959.db");
        assert_eq!(file_name(1_796_169_600 + 3_723), "arena-20261202-010203.db");
    }

    #[test]
    fn prune_keeps_the_newest_and_ignores_other_files() {
        let dir = tempfile::tempdir().unwrap();
        for name in [
            "arena-20260101-000000.db",
            "arena-20260102-000000.db",
            "arena-20260103-000000.db",
            "notes.txt",
        ] {
            std::fs::write(dir.path().join(name), b"x").unwrap();
        }
        prune(dir.path(), 2).unwrap();
        let mut left: Vec<_> = std::fs::read_dir(dir.path())
            .unwrap()
            .map(|e| e.unwrap().file_name().into_string().unwrap())
            .collect();
        left.sort();
        assert_eq!(
            left,
            [
                "arena-20260102-000000.db",
                "arena-20260103-000000.db",
                "notes.txt"
            ]
        );
    }
}
