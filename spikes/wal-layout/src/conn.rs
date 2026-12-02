//! One connection API over rusqlite and sqlx, so both run exactly the same SQL.

use std::{
    collections::HashMap,
    path::Path,
    sync::{
        Arc,
        atomic::{AtomicU64, Ordering},
    },
};

use rusqlite::{
    ErrorCode, ToSql,
    hooks::Wal,
    params_from_iter,
    types::{ToSqlOutput, ValueRef},
};
use sqlx::{ConnectOptions, Row, sqlite::SqliteConnectOptions};

use crate::{BoxError, Res};

/// Writer pragmas of ARCHITECTURE §6 (`page_size` is fixed when the database is created).
pub const WRITER_PRAGMAS: &str = "PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; \
    PRAGMA wal_autocheckpoint=0; PRAGMA cache_size=-131072; PRAGMA journal_size_limit=67108864; \
    PRAGMA temp_store=MEMORY; PRAGMA busy_timeout=5000;";

pub enum Val<'a> {
    Int(i64),
    Real(f64),
    Blob(&'a [u8]),
}

impl ToSql for Val<'_> {
    fn to_sql(&self) -> rusqlite::Result<ToSqlOutput<'_>> {
        Ok(ToSqlOutput::Borrowed(match *self {
            Self::Int(i) => ValueRef::Integer(i),
            Self::Real(f) => ValueRef::Real(f),
            Self::Blob(b) => ValueRef::Blob(b),
        }))
    }
}

pub trait Conn: Sized {
    async fn exec_batch(&mut self, sql: &str) -> Res<()>;
    /// Run one statement with cached preparation; returns the rows changed.
    async fn execute(&mut self, sql: &str, params: &[Val<'_>]) -> Res<usize>;
    /// Run a query returning one row; its first four columns as numbers.
    async fn query4(&mut self, sql: &str, params: &[Val<'_>]) -> Res<[f64; 4]>;
    /// True when `err` is SQLITE_BUSY (including BUSY_SNAPSHOT of BEGIN CONCURRENT).
    fn is_busy(_err: &BoxError) -> bool {
        false
    }
}

/// WAL frames appended, counted from the `wal_hook` page count after each commit.
#[derive(Default)]
pub struct WalFrames {
    last: AtomicU64,
    total: AtomicU64,
}

impl WalFrames {
    fn record(&self, pages: u64) {
        let previous = self.last.swap(pages, Ordering::AcqRel);
        let appended = if pages >= previous {
            pages - previous
        } else {
            pages
        };
        self.total.fetch_add(appended, Ordering::AcqRel);
    }

    pub fn total(&self) -> u64 {
        self.total.load(Ordering::Acquire)
    }
}

pub struct RusqliteConn(rusqlite::Connection);

impl RusqliteConn {
    pub fn open(path: &Path, frames: Arc<WalFrames>) -> Res<Self> {
        let mut conn = rusqlite::Connection::open(path)?;
        conn.execute_batch(WRITER_PRAGMAS)?;
        conn.set_prepared_statement_cache_capacity(128);
        conn.wal_hook(Some(move |_: &mut Wal, pages: i32| {
            frames.record(pages as u64);
            Ok(())
        }))?;
        Ok(Self(conn))
    }
}

impl Conn for RusqliteConn {
    async fn exec_batch(&mut self, sql: &str) -> Res<()> {
        Ok(self.0.execute_batch(sql)?)
    }

    async fn execute(&mut self, sql: &str, params: &[Val<'_>]) -> Res<usize> {
        Ok(self
            .0
            .prepare_cached(sql)?
            .execute(params_from_iter(params))?)
    }

    async fn query4(&mut self, sql: &str, params: &[Val<'_>]) -> Res<[f64; 4]> {
        Ok(self
            .0
            .prepare_cached(sql)?
            .query_row(params_from_iter(params), |r| {
                Ok([r.get(0)?, r.get(1)?, r.get(2)?, r.get::<_, i64>(3)? as f64])
            })?)
    }

    fn is_busy(err: &BoxError) -> bool {
        err.downcast_ref::<rusqlite::Error>()
            .is_some_and(|e| e.sqlite_error_code() == Some(ErrorCode::DatabaseBusy))
    }
}

/// sqlx 0.9 only takes `'static` SQL text without a copy, so each distinct statement is leaked
/// once, as production code holding its statements in constants would.
pub struct SqlxConn {
    conn: sqlx::SqliteConnection,
    statics: HashMap<String, &'static str>,
}

impl SqlxConn {
    pub async fn open(path: &Path) -> Res<Self> {
        let mut conn = SqliteConnectOptions::new().filename(path).connect().await?;
        sqlx::raw_sql(WRITER_PRAGMAS).execute(&mut conn).await?;
        Ok(Self {
            conn,
            statics: HashMap::new(),
        })
    }

    fn intern(&mut self, sql: &str) -> &'static str {
        if let Some(&interned) = self.statics.get(sql) {
            return interned;
        }
        let interned: &'static str = Box::leak(sql.to_owned().into_boxed_str());
        self.statics.insert(sql.to_owned(), interned);
        interned
    }
}

impl Conn for SqlxConn {
    async fn exec_batch(&mut self, sql: &str) -> Res<()> {
        let sql = self.intern(sql);
        sqlx::raw_sql(sql).execute(&mut self.conn).await?;
        Ok(())
    }

    async fn execute(&mut self, sql: &str, params: &[Val<'_>]) -> Res<usize> {
        let sql = self.intern(sql);
        let mut query = sqlx::query(sql);
        for value in params {
            query = match *value {
                Val::Int(i) => query.bind(i),
                Val::Real(f) => query.bind(f),
                Val::Blob(b) => query.bind(b),
            };
        }
        Ok(query.execute(&mut self.conn).await?.rows_affected() as usize)
    }

    async fn query4(&mut self, sql: &str, params: &[Val<'_>]) -> Res<[f64; 4]> {
        let sql = self.intern(sql);
        let mut query = sqlx::query(sql);
        for value in params {
            query = match *value {
                Val::Int(i) => query.bind(i),
                Val::Real(f) => query.bind(f),
                Val::Blob(b) => query.bind(b),
            };
        }
        let row = query.fetch_one(&mut self.conn).await?;
        Ok([
            row.try_get(0)?,
            row.try_get(1)?,
            row.try_get(2)?,
            row.try_get::<i64, _>(3)? as f64,
        ])
    }
}
