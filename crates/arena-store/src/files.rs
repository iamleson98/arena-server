//! Private files and the single-instance lock. Everything the store creates is readable by the
//! service user only (the umask is not trusted).

use std::{
    fs::{DirBuilder, File, OpenOptions, TryLockError},
    os::unix::fs::{DirBuilderExt, OpenOptionsExt},
    path::{Path, PathBuf},
};

use crate::error::StoreError;

const FILE_MODE: u32 = 0o600;
const DIR_MODE: u32 = 0o700;

fn lock_path(db: &Path) -> PathBuf {
    let mut path = db.as_os_str().to_owned();
    path.push(".lock");
    path.into()
}

/// Creates the missing parent directories (0700), takes the instance lock, then creates the
/// database file (0600) if absent, so SQLite finds an existing file and its `-wal`/`-shm` files
/// inherit the mode. Returns the lock: keep it for as long as the database is in use.
pub(crate) fn prepare(db: &Path) -> Result<File, StoreError> {
    if let Some(parent) = db.parent().filter(|p| !p.as_os_str().is_empty()) {
        DirBuilder::new()
            .recursive(true)
            .mode(DIR_MODE)
            .create(parent)?;
    }
    let guard = lock(db)?;
    create_private(db, false)?;
    Ok(guard)
}

/// Creates `path` with mode 0600 if it does not exist. With `exclusive` an existing file is an
/// error.
pub(crate) fn create_private(path: &Path, exclusive: bool) -> Result<File, StoreError> {
    let mut options = OpenOptions::new();
    options.write(true).mode(FILE_MODE);
    if exclusive {
        options.create_new(true);
    } else {
        options.create(true).truncate(false);
    }
    Ok(options.open(path)?)
}

/// Takes the exclusive, non-blocking advisory lock on `<db>.lock`; it is held until the
/// returned file is dropped (or the process dies, `kill -9` included).
fn lock(db: &Path) -> Result<File, StoreError> {
    let file = create_private(&lock_path(db), false)?;
    match file.try_lock() {
        Ok(()) => Ok(file),
        Err(TryLockError::WouldBlock) => Err(StoreError::Locked),
        Err(TryLockError::Error(e)) => Err(e.into()),
    }
}
