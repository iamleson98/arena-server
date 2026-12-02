//! The one error type of the store.

use arena_core::codec::CodecError;
use thiserror::Error;

#[derive(Debug, Error)]
pub enum StoreError {
    #[error("sqlite: {0}")]
    Sql(#[from] sqlx::Error),
    #[error("codec: {0}")]
    Codec(#[from] CodecError),
    #[error("io: {0}")]
    Io(#[from] std::io::Error),
    /// SQLITE_BUSY survived the busy timeout and every bounded retry; nothing was written.
    #[error("database busy after {retries} retries")]
    Busy { retries: u32 },
    #[error("value out of range for {0}")]
    OutOfRange(&'static str),
    #[error("stored data is inconsistent: {0}")]
    Corrupt(&'static str),
    #[error("database schema version {found} is newer than the supported {supported}")]
    SchemaTooNew { found: u32, supported: u32 },
    #[error("no rotation is pending")]
    NoRotationPending,
}

impl StoreError {
    /// True for SQLITE_BUSY and SQLITE_LOCKED (every extended code of them).
    pub fn is_busy(&self) -> bool {
        let StoreError::Sql(sqlx::Error::Database(err)) = self else {
            return false;
        };
        err.code()
            .and_then(|code| code.parse::<i32>().ok())
            .is_some_and(|code| matches!(code & 0xff, 5 | 6))
    }
}
