//! SQLite journal, writer, rotation, recovery, archive and reads (slice 4).
//!
//! `arena-store` knows nothing about the server: the caller maps its shard types onto
//! [`EndedGame`] and drives [`Writer::write_batch`], the [`Rotator`] and [`Reader::recover`].

mod archive;
mod ban;
mod checkpoint;
mod config;
mod conn;
mod error;
mod files;
mod pgn;
mod reader;
mod recovery;
mod rotation;
mod schema;
mod types;
mod validate;
mod writer;

pub use ban::BanOp;
pub use checkpoint::{
    CheckpointHandle, CheckpointKind, CheckpointStats, Checkpointer, TruncatePause,
};
pub use config::{CheckpointConfig, PAGE_SIZE, StoreConfig};
pub use error::{ErrorClass, StoreError};
pub use reader::{
    ArchivedGame, GameCursor, GameEnd, GameSummary, LEADERBOARD_SCAN, LeaderRow, LeaderboardQuery,
    MAX_PAGE, MAX_SEASON_PAGE, Reader,
};
pub use recovery::{RecoveredGame, Recovery, RecoveryStats};
pub use rotation::{RotationBegun, RotationFinished, Rotator};
pub use schema::SCHEMA_VERSION;
pub use types::{
    CommitInfo, EndedGame, QuarantineReason, Quarantined, RatedGame, RatedResult, RatedSide,
    RatingOutcome, WriterStats,
};
pub use writer::Writer;

/// All four handles of one database.
pub struct Store {
    pub writer: Writer,
    pub reader: Reader,
    pub checkpointer: Checkpointer,
}

impl Store {
    /// Opens the database (creating and migrating it first), then the read pool and the
    /// checkpoint connection. [`StoreError::Locked`] when another `Store` or process has it
    /// open (the lock lives in the [`Writer`]; keep the writer alive).
    pub async fn open(cfg: &StoreConfig) -> Result<Self, StoreError> {
        let writer = Writer::open(cfg).await?;
        let reader = Reader::open(cfg).await?;
        let checkpointer = Checkpointer::open(cfg).await?;
        Ok(Self {
            writer,
            reader,
            checkpointer,
        })
    }

    /// A consistent backup of the database at `dest` (see [`Reader::backup_to`]), with TRUNCATE
    /// checkpoints held back meanwhile. Needs the whole `Store`; after moving the checkpointer
    /// into [`Checkpointer::spawn`] call [`Reader::backup_to`] with
    /// [`CheckpointHandle::pause_truncate`] instead.
    pub async fn backup_to(&self, dest: &std::path::Path) -> Result<(), StoreError> {
        let pause = self.checkpointer.pause_truncate();
        self.reader.backup_to(dest, &pause).await
    }
}

#[cfg(test)]
mod tests {
    use sqlx::Row;

    use super::*;

    /// The pragmas of ARCHITECTURE section 6, read back from live connections.
    #[tokio::test]
    async fn connections_carry_the_documented_pragmas() {
        let dir = tempfile::tempdir().unwrap();
        let cfg = StoreConfig::new(dir.path().join("arena.db"));
        let mut store = Store::open(&cfg).await.unwrap();

        async fn pragma(conn: &mut sqlx::SqliteConnection, name: &'static str) -> i64 {
            sqlx::query(sqlx::AssertSqlSafe(format!("PRAGMA {name}")))
                .fetch_one(conn)
                .await
                .unwrap()
                .try_get(0)
                .unwrap()
        }
        let expected = [
            ("synchronous", 1), // NORMAL
            ("page_size", 4096),
            ("temp_store", 2), // MEMORY
            ("journal_size_limit", 64 << 20),
        ];
        let writer = &mut store.writer.conn;
        for (name, value) in expected {
            assert_eq!(pragma(writer, name).await, value, "writer {name}");
        }
        assert_eq!(pragma(writer, "wal_autocheckpoint").await, 0);
        assert_eq!(pragma(writer, "cache_size").await, -131_072);

        let mut reader = store.reader.pool.acquire().await.unwrap();
        for (name, value) in expected {
            assert_eq!(pragma(&mut reader, name).await, value, "reader {name}");
        }
        assert_eq!(pragma(&mut reader, "query_only").await, 1);
        assert_eq!(pragma(&mut reader, "mmap_size").await, 512 << 20);
        assert_eq!(pragma(&mut reader, "busy_timeout").await, 2000);
        let write = sqlx::query("UPDATE meta SET value = 1 WHERE key = 'rotating'")
            .execute(&mut *reader)
            .await;
        assert!(write.is_err(), "the read pool must refuse writes");
        assert_eq!(store.reader.pool.options().get_max_connections(), 4);
    }
}
