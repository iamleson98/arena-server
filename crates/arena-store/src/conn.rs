//! Connection options: the pragmas of ARCHITECTURE section 6, per connection role.

use std::path::Path;

use sqlx::sqlite::{SqliteConnectOptions, SqliteJournalMode, SqliteSynchronous};

use crate::config::{PAGE_SIZE, StoreConfig};

fn base(path: &Path) -> SqliteConnectOptions {
    SqliteConnectOptions::new()
        .filename(path)
        .page_size(PAGE_SIZE)
        .journal_mode(SqliteJournalMode::Wal)
        .synchronous(SqliteSynchronous::Normal)
        .foreign_keys(false)
        .pragma("temp_store", "MEMORY")
        .pragma("journal_size_limit", "67108864")
}

/// The single writer: creates the file, never auto-checkpoints, 128 MiB page cache.
pub(crate) fn writer(cfg: &StoreConfig) -> SqliteConnectOptions {
    base(&cfg.path)
        .create_if_missing(true)
        .busy_timeout(cfg.writer_busy_timeout)
        .pragma("wal_autocheckpoint", "0")
        .pragma("cache_size", "-131072")
}

/// The checkpoint connection: its own connection, never auto-checkpoints either.
pub(crate) fn checkpointer(cfg: &StoreConfig) -> SqliteConnectOptions {
    base(&cfg.path)
        .busy_timeout(cfg.writer_busy_timeout)
        .pragma("wal_autocheckpoint", "0")
}

/// Read pool connections: `query_only`, 512 MiB mmap.
pub(crate) fn reader(cfg: &StoreConfig) -> SqliteConnectOptions {
    base(&cfg.path)
        .busy_timeout(cfg.reader_busy_timeout)
        .pragma("query_only", "1")
        .pragma("mmap_size", "536870912")
}
