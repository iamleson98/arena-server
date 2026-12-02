//! The single writer connection: one `BEGIN IMMEDIATE` transaction per batch.

use std::{
    sync::LazyLock,
    time::{Duration, Instant},
};

use arena_core::codec::{JournalRec, encode_archive};
use sqlx::{Connection, SqliteConnection};

use crate::{
    archive::{Archived, archive_game},
    config::StoreConfig,
    conn,
    error::StoreError,
    schema::{self, JOURNAL_TABLES, META_ACTIVE, META_ROTATING, meta_value},
    types::{
        CommitInfo, EndedGame, KIND_CREATE, KIND_END, KIND_MOVE, KIND_SNAPSHOT, WriterStats, to_i64,
    },
};

/// Rows per multi-row insert, largest first (D-17).
const CHUNKS: [usize; 4] = [256, 64, 16, 1];

/// `INSERTS[table][chunk]`: multi-row insert statements, built once. Table names come from the
/// closed `JOURNAL_TABLES` set; every value is a bound parameter.
static INSERTS: LazyLock<[[String; 4]; 2]> = LazyLock::new(|| {
    JOURNAL_TABLES.map(|table| {
        CHUNKS.map(|rows| {
            let tuples = vec!["(?,?,?,?)"; rows].join(",");
            format!("INSERT INTO {table}(game_id, kind, ply, payload) VALUES {tuples}")
        })
    })
});

const BUMP_HIGH_WATER: &str = "UPDATE meta SET value = MAX(value, ?) WHERE key = 'id_high_water'";

/// One encoded journal row: columns plus the payload's span in the scratch buffer.
struct Row {
    game_id: i64,
    kind: i64,
    ply: i64,
    start: usize,
    end: usize,
}

pub struct Writer {
    pub(crate) conn: SqliteConnection,
    pub(crate) active: usize,
    pub(crate) rotating: bool,
    busy_retries: u32,
    busy_backoff: Duration,
    rows: Vec<Row>,
    scratch: Vec<u8>,
    pub(crate) stats: WriterStats,
}

impl Writer {
    /// Opens (creating it if needed) the database, applies pending migrations and reads the
    /// active journal table.
    pub async fn open(cfg: &StoreConfig) -> Result<Self, StoreError> {
        use sqlx::ConnectOptions;
        let mut conn = conn::writer(cfg).connect().await?;
        schema::migrate(&mut conn).await?;
        let active = usize::try_from(meta_value(&mut conn, META_ACTIVE).await?)
            .ok()
            .filter(|a| *a < 2)
            .ok_or(StoreError::Corrupt("active journal"))?;
        let rotating = meta_value(&mut conn, META_ROTATING).await? == 1;
        Ok(Self {
            conn,
            active,
            rotating,
            busy_retries: cfg.busy_retries,
            busy_backoff: cfg.busy_backoff,
            rows: Vec::new(),
            scratch: Vec::new(),
            stats: WriterStats::default(),
        })
    }

    /// The journal table (0 or 1) records are appended to.
    pub fn active_table(&self) -> usize {
        self.active
    }

    /// True between `begin_rotation` and `finish_rotation` (also right after a restart that
    /// interrupted a rotation).
    pub fn rotation_pending(&self) -> bool {
        self.rotating
    }

    pub fn stats(&self) -> WriterStats {
        self.stats
    }

    /// Commits `records` (appended to the active journal table) and the archive transaction of
    /// every game in `ended` as ONE transaction. It never appends an `End` record of its own:
    /// the shard's stream already carries it.
    ///
    /// Idempotent for the archive part: an ended game whose `game` row exists is ignored (not
    /// rated again). Journal records are appended again on a replay; recovery tolerates the
    /// duplicates. On `Err` nothing of the batch is visible and the caller may resend the same
    /// batch. SQLITE_BUSY is retried a bounded number of times (`StoreConfig::busy_retries`),
    /// each time after the rollback.
    pub async fn write_batch(
        &mut self,
        records: &[JournalRec],
        ended: &[EndedGame],
    ) -> Result<CommitInfo, StoreError> {
        if records.is_empty() && ended.is_empty() {
            return Ok(CommitInfo::default());
        }
        self.encode(records)?;
        let archives = ended
            .iter()
            .map(|e| encode_archive(&e.moves, &e.clk_cs))
            .collect::<Result<Vec<_>, _>>()?;
        let high_water = high_water(records, ended)?;

        let begun = Instant::now();
        let mut retries = 0;
        let mut info = loop {
            match self.commit_once(ended, &archives, high_water).await {
                Ok(info) => break info,
                Err(e) if e.is_busy() => {
                    if retries >= self.busy_retries {
                        return Err(StoreError::Busy { retries });
                    }
                    retries += 1;
                    tokio::time::sleep(self.busy_backoff * retries).await;
                }
                Err(e) => return Err(e),
            }
        };
        info.latency = begun.elapsed();
        info.retries = retries;
        self.stats.batches += 1;
        self.stats.records += info.records as u64;
        self.stats.archived += info.archived as u64;
        self.stats.replayed += info.replayed as u64;
        self.stats.rating_failures += info.rating_failures as u64;
        self.stats.busy_retries += u64::from(retries);
        Ok(info)
    }

    /// Encodes every record into the scratch buffer (one allocation reused across batches).
    fn encode(&mut self, records: &[JournalRec]) -> Result<(), StoreError> {
        self.rows.clear();
        self.scratch.clear();
        for rec in records {
            let start = self.scratch.len();
            rec.encode(&mut self.scratch)?;
            let (kind, ply) = match rec {
                JournalRec::Create(_) => (KIND_CREATE, 0),
                JournalRec::Move(m) => (KIND_MOVE, i64::from(m.ply)),
                JournalRec::Snapshot(s) => (
                    KIND_SNAPSHOT,
                    i64::try_from(s.moves.len()).map_err(|_| StoreError::OutOfRange("plies"))?,
                ),
                JournalRec::End(_) => (KIND_END, 0),
            };
            self.rows.push(Row {
                game_id: to_i64(rec.game_id(), "game id")?,
                kind,
                ply,
                start,
                end: self.scratch.len(),
            });
        }
        Ok(())
    }

    /// One attempt: the whole batch in one transaction, rolled back on any error.
    async fn commit_once(
        &mut self,
        ended: &[EndedGame],
        archives: &[Vec<u8>],
        high_water: Option<i64>,
    ) -> Result<CommitInfo, StoreError> {
        let mut tx = self.conn.begin_with("BEGIN IMMEDIATE").await?;
        let body = async {
            let mut info = CommitInfo {
                records: self.rows.len(),
                ..CommitInfo::default()
            };
            insert_journal(&mut tx, self.active, &self.rows, &self.scratch).await?;
            for (game, archive) in ended.iter().zip(archives) {
                match archive_game(&mut tx, game, archive).await? {
                    Archived::New { rating_failed } => {
                        info.archived += 1;
                        info.rating_failures += usize::from(rating_failed);
                    }
                    Archived::Replayed => info.replayed += 1,
                }
            }
            if let Some(id) = high_water {
                sqlx::query(BUMP_HIGH_WATER)
                    .bind(id)
                    .execute(&mut *tx)
                    .await?;
            }
            Ok::<_, StoreError>(info)
        }
        .await;
        match body {
            Ok(info) => {
                tx.commit().await?;
                Ok(info)
            }
            Err(e) => {
                let _ = tx.rollback().await;
                Err(e)
            }
        }
    }
}

/// Largest game id of the batch's `Create` records and ended games (they raise the id
/// high-water mark that `GameIdGen::resume` needs).
fn high_water(records: &[JournalRec], ended: &[EndedGame]) -> Result<Option<i64>, StoreError> {
    let creates = records.iter().filter_map(|r| match r {
        JournalRec::Create(c) => Some(c.game_id),
        _ => None,
    });
    let archived = ended.iter().map(|e| e.header.game_id);
    creates
        .chain(archived)
        .max()
        .map(|id| to_i64(id, "game id"))
        .transpose()
}

fn chunk_rows(left: usize) -> usize {
    CHUNKS.into_iter().find(|&n| n <= left).unwrap_or(1)
}

/// Multi-row inserts of 256/64/16/1 rows through cached statements.
async fn insert_journal(
    conn: &mut SqliteConnection,
    table: usize,
    rows: &[Row],
    payloads: &[u8],
) -> Result<(), StoreError> {
    let mut left = rows;
    while !left.is_empty() {
        let n = chunk_rows(left.len());
        let (head, rest) = left.split_at(n);
        let slot = CHUNKS
            .iter()
            .position(|&c| c == n)
            .unwrap_or(CHUNKS.len() - 1);
        let sql: &'static str = INSERTS[table][slot].as_str();
        let mut query = sqlx::query(sql);
        for row in head {
            query = query
                .bind(row.game_id)
                .bind(row.kind)
                .bind(row.ply)
                .bind(&payloads[row.start..row.end]);
        }
        query.execute(&mut *conn).await?;
        left = rest;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn chunks_are_256_64_16_1() {
        let mut left = 2048 + 64 + 17;
        let mut sizes = Vec::new();
        while left > 0 {
            let n = chunk_rows(left);
            sizes.push(n);
            left -= n;
        }
        assert_eq!(sizes.iter().sum::<usize>(), 2048 + 64 + 17);
        assert!(sizes.iter().all(|s| CHUNKS.contains(s)));
        assert_eq!(sizes[..8], [256; 8]);
    }
}
