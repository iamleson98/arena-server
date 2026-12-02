//! Periodic online backups into a directory on this box (`docs/RUNBOOK.md`).
//!
//! The server holds the database's single-instance lock, so a backup cannot be a second process
//! opening the file: the server makes the copy itself, on a timer, with `VACUUM INTO` on a
//! dedicated read-only connection (`Reader::backup_to`) while TRUNCATE checkpoints are paused.
//! Writes continue. Each copy is written under a `.partial` name, flushed to disk and renamed
//! when complete (then the directory is flushed), and only the newest `keep` copies stay. Getting
//! them off the box is the owner's `rclone` cron.
//!
//! A backup must never fill the disk the database lives on. Before each copy the backup
//! directory is pruned to `keep - 1` copies, and the copy is skipped (and counted in
//! `arena_backup_failures_total`) unless the filesystem has more than twice the database and
//! WAL size plus `backup.min_free_bytes` free. [`spawn_disk_gauge`] exports the free bytes of
//! the database's filesystem as `arena_disk_free_bytes`.
//!
//! [`BackupHandle::stop`] never waits for a copy: it ends the task, the `.partial` file is
//! removed by the next copy (the next start) and the store's own connection finishes or
//! abandons the `VACUUM INTO` on its own thread.

use std::future::Future;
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
/// How often the free disk space is sampled.
const DISK_SAMPLE_EVERY: Duration = Duration::from_secs(10);

/// Writes a consistent copy of the database to a path (`VACUUM INTO`).
pub trait Copier: Send + Sync + 'static {
    fn copy_to<'a>(
        &'a self,
        dest: &'a Path,
    ) -> impl Future<Output = Result<(), StoreError>> + Send + 'a;
}

/// The store's own copier: `VACUUM INTO` on a read-only connection with TRUNCATE paused.
pub struct StoreCopier {
    pub reader: Arc<Reader>,
    pub checkpoint: Arc<CheckpointHandle>,
}

impl Copier for StoreCopier {
    async fn copy_to(&self, dest: &Path) -> Result<(), StoreError> {
        let pause = self.checkpoint.pause_truncate();
        self.reader.backup_to(dest, &pause).await
    }
}

pub struct BackupHandle {
    stop: Option<oneshot::Sender<()>>,
    join: JoinHandle<()>,
}

impl BackupHandle {
    /// Ends the timer and any copy in progress (see the module docs); returns at once.
    pub async fn stop(mut self) {
        if let Some(stop) = self.stop.take() {
            let _ = stop.send(());
        }
        self.join.abort();
        let _ = self.join.await;
    }
}

pub struct BackupParams {
    pub dir: PathBuf,
    pub interval: Duration,
    pub keep: usize,
    /// The database file (its size and its WAL's size set how much a copy may need).
    pub db_path: PathBuf,
    /// Free bytes that must remain beyond twice the database size.
    pub min_free_bytes: u64,
}

/// Creates the directory (0700) and starts the timer. The first copy is made after one interval.
pub fn spawn<C: Copier>(
    params: BackupParams,
    copier: C,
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
            match backup_once(&copier, &params, &metrics).await {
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

/// Samples the free bytes of the filesystem holding `path` into `arena_disk_free_bytes`.
pub fn spawn_disk_gauge(path: PathBuf, metrics: Arc<StoreMetrics>) -> JoinHandle<()> {
    tokio::spawn(async move {
        loop {
            match free_bytes(&path) {
                Ok(free) => metrics.disk_free_bytes.store(free, Ordering::Relaxed),
                Err(error) => tracing::warn!(%error, "cannot read the free disk space"),
            }
            sleep(DISK_SAMPLE_EVERY).await;
        }
    })
}

/// Bytes available to this user on the filesystem holding `path`.
pub fn free_bytes(path: &Path) -> io::Result<u64> {
    let stat = rustix::fs::statvfs(path)?;
    Ok(stat.f_bavail.saturating_mul(stat.f_frsize))
}

/// A copy needs at most the database and its WAL once; twice that, plus the margin, must be
/// free so a backup can never be what fills the disk.
fn enough_space(free: u64, db_bytes: u64, margin: u64) -> bool {
    free > db_bytes.saturating_mul(2).saturating_add(margin)
}

fn db_bytes(db: &Path) -> u64 {
    let size = |p: &Path| std::fs::metadata(p).map_or(0, |m| m.len());
    let mut wal = db.as_os_str().to_owned();
    wal.push("-wal");
    size(db).saturating_add(size(Path::new(&wal)))
}

#[derive(Debug, thiserror::Error)]
enum BackupError {
    #[error(transparent)]
    Store(#[from] StoreError),
    #[error(transparent)]
    Io(#[from] io::Error),
    #[error("the file task failed")]
    Join,
    #[error(
        "not enough free disk space for a backup: {free} bytes free, more than {needed} needed"
    )]
    NoSpace { free: u64, needed: u64 },
}

/// One backup now; returns the finished file.
async fn backup_once<C: Copier>(
    copier: &C,
    params: &BackupParams,
    metrics: &StoreMetrics,
) -> Result<PathBuf, BackupError> {
    let dir = params.dir.clone();
    let keep = params.keep;
    let name = file_name(crate::conn::unix_ms() / 1000);
    let final_path = dir.join(&name);
    let partial = dir.join(format!("{name}{PARTIAL}"));
    let db = params.db_path.clone();
    let margin = params.min_free_bytes;
    // Make room first: with `keep - 1` copies left the new one brings it back to `keep`.
    let (free, db_size) = tokio::task::spawn_blocking({
        let dir = dir.clone();
        move || -> io::Result<(u64, u64)> {
            remove_partials(&dir)?;
            prune(&dir, keep.saturating_sub(1))?;
            Ok((free_bytes(&dir)?, db_bytes(&db)))
        }
    })
    .await
    .map_err(|_| BackupError::Join)??;
    metrics.disk_free_bytes.store(free, Ordering::Relaxed);
    if !enough_space(free, db_size, margin) {
        return Err(BackupError::NoSpace {
            free,
            needed: db_size.saturating_mul(2).saturating_add(margin),
        });
    }
    if let Err(error) = copier.copy_to(&partial).await {
        let _ = tokio::fs::remove_file(&partial).await;
        return Err(error.into());
    }
    let (from, to) = (partial, final_path.clone());
    tokio::task::spawn_blocking(move || publish(&from, &to, &dir, keep))
        .await
        .map_err(|_| BackupError::Join)??;
    Ok(final_path)
}

/// Flushes the finished copy, renames it into place, flushes the directory entry, prunes.
fn publish(partial: &Path, final_path: &Path, dir: &Path, keep: usize) -> io::Result<()> {
    std::fs::File::open(partial)?.sync_all()?;
    std::fs::rename(partial, final_path)?;
    std::fs::File::open(dir)?.sync_all()?;
    prune(dir, keep)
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
    use std::sync::atomic::AtomicUsize;

    use arena_store::CheckpointStats;

    use super::*;
    use crate::supervisor::Supervisor;

    #[test]
    fn names_are_utc_timestamps() {
        assert_eq!(file_name(0), "arena-19700101-000000.db");
        assert_eq!(file_name(951_782_400 + 86_399), "arena-20000229-235959.db");
        assert_eq!(file_name(1_796_169_600 + 3_723), "arena-20261202-010203.db");
    }

    fn names(dir: &Path) -> Vec<String> {
        let mut left: Vec<_> = std::fs::read_dir(dir)
            .unwrap()
            .map(|e| e.unwrap().file_name().into_string().unwrap())
            .collect();
        left.sort();
        left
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
        assert_eq!(
            names(dir.path()),
            [
                "arena-20260102-000000.db",
                "arena-20260103-000000.db",
                "notes.txt"
            ]
        );
    }

    #[test]
    fn a_copy_needs_twice_the_database_plus_the_margin_free() {
        assert!(enough_space(2_001, 1_000, 0));
        assert!(!enough_space(2_000, 1_000, 0), "the margin is strict");
        assert!(!enough_space(2_500, 1_000, 500));
        assert!(enough_space(2_501, 1_000, 500));
        assert!(!enough_space(u64::MAX, u64::MAX, 1), "no overflow");
        assert!(free_bytes(Path::new(".")).unwrap() > 0);
    }

    /// A copier that writes a small file and can be told to hang afterwards.
    struct Fake {
        calls: Arc<AtomicUsize>,
        hang: bool,
        /// Dropped with the hung copy: the test sees the copy was cancelled.
        held: Arc<()>,
    }

    impl Fake {
        fn new(hang: bool) -> (Self, Arc<AtomicUsize>, Arc<()>) {
            let calls = Arc::new(AtomicUsize::new(0));
            let held = Arc::new(());
            let fake = Self {
                calls: Arc::clone(&calls),
                hang,
                held: Arc::clone(&held),
            };
            (fake, calls, held)
        }
    }

    impl Copier for Fake {
        async fn copy_to(&self, dest: &Path) -> Result<(), StoreError> {
            self.calls.fetch_add(1, Ordering::SeqCst);
            std::fs::write(dest, b"SQLite format 3\0 body")?;
            if self.hang {
                let _held = Arc::clone(&self.held);
                std::future::pending::<()>().await;
            }
            Ok(())
        }
    }

    fn params(dir: &Path, keep: usize, min_free_bytes: u64) -> BackupParams {
        BackupParams {
            dir: dir.to_owned(),
            interval: Duration::from_millis(20),
            keep,
            db_path: dir.join("missing.db"),
            min_free_bytes,
        }
    }

    fn metrics() -> Arc<StoreMetrics> {
        StoreMetrics::new(Arc::new(CheckpointStats::default()))
    }

    #[tokio::test]
    async fn a_backup_prunes_first_then_lands_flushed_and_renamed() {
        let dir = tempfile::tempdir().unwrap();
        for name in [
            "arena-20200101-000000.db",
            "arena-20200102-000000.db",
            "arena-20200103-000000.db",
            "stale.db.partial",
        ] {
            std::fs::write(dir.path().join(name), b"x").unwrap();
        }
        let (fake, calls, _) = Fake::new(false);
        let m = metrics();
        let path = backup_once(&fake, &params(dir.path(), 2, 0), &m)
            .await
            .unwrap();
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        let left = names(dir.path());
        assert_eq!(left.len(), 2, "keep = 2: {left:?}");
        assert_eq!(left[0], "arena-20200103-000000.db");
        assert_eq!(left[1], path.file_name().unwrap().to_string_lossy());
        assert!(
            std::fs::read(&path)
                .unwrap()
                .starts_with(b"SQLite format 3")
        );
        assert!(m.disk_free_bytes.load(Ordering::Relaxed) > 0);
    }

    #[tokio::test]
    async fn a_copy_is_refused_without_enough_free_space_and_counted() {
        let dir = tempfile::tempdir().unwrap();
        let (fake, calls, _) = Fake::new(false);
        let m = metrics();
        let handle = spawn(
            params(dir.path(), 1, u64::MAX),
            fake,
            Arc::clone(&m),
            Supervisor::detached().guard("backup"),
        )
        .unwrap();
        for _ in 0..200 {
            if m.backup_failures_total.load(Ordering::Relaxed) > 0 {
                break;
            }
            sleep(Duration::from_millis(10)).await;
        }
        handle.stop().await;
        assert!(m.backup_failures_total.load(Ordering::Relaxed) >= 1);
        assert_eq!(m.backups_total.load(Ordering::Relaxed), 0);
        assert_eq!(calls.load(Ordering::SeqCst), 0, "no copy was started");
        assert!(names(dir.path()).is_empty());
    }

    #[tokio::test]
    async fn stopping_does_not_wait_for_a_copy_in_progress() {
        let dir = tempfile::tempdir().unwrap();
        let (fake, calls, held) = Fake::new(true);
        let handle = spawn(
            params(dir.path(), 2, 0),
            fake,
            metrics(),
            Supervisor::detached().guard("backup"),
        )
        .unwrap();
        for _ in 0..200 {
            if calls.load(Ordering::SeqCst) > 0 {
                break;
            }
            sleep(Duration::from_millis(10)).await;
        }
        assert_eq!(calls.load(Ordering::SeqCst), 1, "a copy is in progress");
        tokio::time::timeout(Duration::from_secs(2), handle.stop())
            .await
            .expect("stop returns while the copy hangs");
        assert_eq!(Arc::strong_count(&held), 1, "the copy was cancelled");
        let left = names(dir.path());
        assert_eq!(left.len(), 1, "only the unfinished .partial: {left:?}");
        assert!(left[0].ends_with(PARTIAL));
    }
}
