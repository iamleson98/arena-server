//! Embedded, versioned, forward-only migrations applied when the writer opens.

use sqlx::{Connection, Row, SqliteConnection};

use crate::error::StoreError;

/// `(version, script)`, ascending. A released script is never edited: add a new one.
const MIGRATIONS: &[(u32, &str)] = &[
    (1, include_str!("../migrations/0001_init.sql")),
    (2, include_str!("../migrations/0002_public.sql")),
    (3, include_str!("../migrations/0003_ban.sql")),
];

pub const SCHEMA_VERSION: u32 = MIGRATIONS[MIGRATIONS.len() - 1].0;

/// Journal table names, indexed by the `active_journal` meta value.
pub(crate) const JOURNAL_TABLES: [&str; 2] = ["journal_0", "journal_1"];

pub(crate) const META_ACTIVE: &str = "active_journal";
pub(crate) const META_ROTATING: &str = "rotating";
pub(crate) const META_ID_HIGH_WATER: &str = "id_high_water";
const META_VERSION: &str = "schema_version";

/// The stored schema version; 0 for an empty database.
async fn current_version(conn: &mut SqliteConnection) -> Result<u32, StoreError> {
    let has_meta =
        sqlx::query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'meta'")
            .fetch_optional(&mut *conn)
            .await?
            .is_some();
    if !has_meta {
        return Ok(0);
    }
    let row = sqlx::query("SELECT value FROM meta WHERE key = ?")
        .bind(META_VERSION)
        .fetch_one(&mut *conn)
        .await?;
    u32::try_from(row.try_get::<i64, _>(0)?).map_err(|_| StoreError::Corrupt("schema version"))
}

/// Applies every pending migration, each in its own transaction together with the version bump.
pub(crate) async fn migrate(conn: &mut SqliteConnection) -> Result<(), StoreError> {
    let current = current_version(conn).await?;
    if current > SCHEMA_VERSION {
        return Err(StoreError::SchemaTooNew {
            found: current,
            supported: SCHEMA_VERSION,
        });
    }
    for &(version, script) in MIGRATIONS.iter().filter(|(v, _)| *v > current) {
        let mut tx = conn.begin_with("BEGIN IMMEDIATE").await?;
        sqlx::raw_sql(script).execute(&mut *tx).await?;
        sqlx::query("UPDATE meta SET value = ? WHERE key = ?")
            .bind(i64::from(version))
            .bind(META_VERSION)
            .execute(&mut *tx)
            .await?;
        tx.commit().await?;
    }
    Ok(())
}

pub(crate) async fn meta_value(conn: &mut SqliteConnection, key: &str) -> Result<i64, StoreError> {
    let row = sqlx::query("SELECT value FROM meta WHERE key = ?")
        .bind(key)
        .fetch_one(conn)
        .await?;
    Ok(row.try_get(0)?)
}
