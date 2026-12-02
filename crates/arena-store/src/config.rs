//! Store configuration with the defaults of ARCHITECTURE section 6.

use std::{path::PathBuf, time::Duration};

pub const PAGE_SIZE: u32 = 4096;
const MIB: u64 = 1024 * 1024;

#[derive(Debug, Clone)]
pub struct CheckpointConfig {
    /// How often the WAL size is sampled (and a TRUNCATE is considered).
    pub sample_every: Duration,
    /// PASSIVE checkpoint interval.
    pub passive_every: Duration,
    /// TRUNCATE instead of PASSIVE once the WAL file is larger than this.
    pub truncate_above_bytes: u64,
    /// SQLite busy timeout of the checkpoint connection. A TRUNCATE waits for readers while it
    /// holds the WAL write lock, so this bounds how long it can stall the writer; on timeout it
    /// is counted as busy and retried on the next tick.
    pub truncate_busy_timeout: Duration,
}

impl Default for CheckpointConfig {
    fn default() -> Self {
        Self {
            sample_every: Duration::from_millis(100),
            passive_every: Duration::from_secs(1),
            truncate_above_bytes: 64 * MIB,
            truncate_busy_timeout: Duration::from_millis(20),
        }
    }
}

/// The database file, its `<db>.lock` file, `-wal`/`-shm` files and backups are created with
/// mode 0600, and a missing parent directory with 0700, regardless of the umask. Run the
/// service with `UMask=0077` in the systemd unit so files other code creates are private too.
#[derive(Debug, Clone)]
pub struct StoreConfig {
    pub path: PathBuf,
    /// Read pool size.
    pub readers: u32,
    pub reader_busy_timeout: Duration,
    /// SQLite busy timeout of the writer (the checkpoint connection has its own, see
    /// [`CheckpointConfig::truncate_busy_timeout`]). Kept short: the shed thresholds are 250 ms.
    pub writer_busy_timeout: Duration,
    /// Extra attempts after a batch fails with SQLITE_BUSY (the batch is rolled back first).
    pub busy_retries: u32,
    /// Sleep before retry n is `busy_backoff * n`.
    pub busy_backoff: Duration,
    /// Journal rotation period (D-17b: 20 s, not 60 s).
    pub rotation_period: Duration,
    pub checkpoint: CheckpointConfig,
}

impl StoreConfig {
    pub fn new(path: impl Into<PathBuf>) -> Self {
        Self {
            path: path.into(),
            readers: 4,
            reader_busy_timeout: Duration::from_millis(2000),
            writer_busy_timeout: Duration::from_millis(250),
            busy_retries: 5,
            busy_backoff: Duration::from_millis(10),
            rotation_period: Duration::from_secs(20),
            checkpoint: CheckpointConfig::default(),
        }
    }
}
