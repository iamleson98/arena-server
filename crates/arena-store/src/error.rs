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
    /// Another process (or another `Store` in this one) holds `<db>.lock`.
    #[error("the database is locked by another instance")]
    Locked,
}

/// What a caller should do about an error (the policy is the caller's, see `Writer::reopen`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ErrorClass {
    /// The same call may succeed later: SQLITE_BUSY, SQLITE_FULL, SQLITE_IOERR, a dead
    /// connection. After repeated failures call `Writer::reopen`; after still more, treat it as
    /// fatal.
    Retriable,
    /// Retrying the same call cannot help (corruption, a read-only or missing file, a newer
    /// schema, another instance): stop or alert.
    Fatal,
    /// This one input can never be stored (codec or range error): set it aside, never retry.
    Poison,
}

impl StoreError {
    pub fn class(&self) -> ErrorClass {
        match self {
            StoreError::Busy { .. } => ErrorClass::Retriable,
            StoreError::Codec(_) | StoreError::OutOfRange(_) => ErrorClass::Poison,
            StoreError::Sql(sqlx::Error::Io(_) | sqlx::Error::WorkerCrashed) => {
                ErrorClass::Retriable
            }
            StoreError::Sql(sqlx::Error::Database(err)) => {
                let primary = err
                    .code()
                    .and_then(|code| code.parse::<i32>().ok())
                    .map(|code| code & 0xff);
                // BUSY, LOCKED, IOERR, FULL.
                if matches!(primary, Some(5 | 6 | 10 | 13)) {
                    ErrorClass::Retriable
                } else {
                    ErrorClass::Fatal
                }
            }
            StoreError::Sql(_)
            | StoreError::Io(_)
            | StoreError::Corrupt(_)
            | StoreError::SchemaTooNew { .. }
            | StoreError::NoRotationPending
            | StoreError::Locked => ErrorClass::Fatal,
        }
    }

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
