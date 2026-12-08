//! The single writer connection: one `BEGIN IMMEDIATE` transaction per batch.

use std::{
    fs::File,
    sync::LazyLock,
    time::{Duration, Instant},
};

use arena_core::codec::JournalRec;
use sqlx::{Connection, SqliteConnection};

use crate::{
    archive::{Archived, archive_game},
    config::StoreConfig,
    conn,
    error::StoreError,
    files,
    schema::{self, JOURNAL_TABLES, META_ACTIVE, META_ROTATING, meta_value},
    types::{
        CommitInfo, EndedGame, KIND_CREATE, KIND_END, KIND_MOVE, KIND_SNAPSHOT, QuarantineReason,
        Quarantined, RatedResult, WriterStats,
    },
    validate,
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
    cfg: StoreConfig,
    /// The `<db>.lock` advisory lock: one writer (one instance) per database.
    _lock: File,
    pub(crate) active: usize,
    pub(crate) rotating: bool,
    pub(crate) busy_retries: u32,
    pub(crate) busy_backoff: Duration,
    rows: Vec<Row>,
    scratch: Vec<u8>,
    pub(crate) stats: WriterStats,
}

impl Writer {
    /// Opens (creating it if needed, with private permissions) the database, takes the instance
    /// lock ([`StoreError::Locked`] when held), applies pending migrations and reads the active
    /// journal table.
    pub async fn open(cfg: &StoreConfig) -> Result<Self, StoreError> {
        use sqlx::ConnectOptions;
        let lock = files::prepare(&cfg.path)?;
        let mut conn = conn::writer(cfg).connect().await?;
        schema::migrate(&mut conn).await?;
        let (active, rotating) = load_state(&mut conn).await?;
        Ok(Self {
            conn,
            cfg: cfg.clone(),
            _lock: lock,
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

    /// Replaces the connection with a fresh one and reloads the rotation state from the
    /// database. For the driver's I/O-failure policy (see [`ErrorClass`](crate::ErrorClass)):
    /// call it after repeated retriable failures. On `Err` the old connection is kept.
    pub async fn reopen(&mut self) -> Result<(), StoreError> {
        use sqlx::ConnectOptions;
        let mut conn = conn::writer(&self.cfg).connect().await?;
        let (active, rotating) = load_state(&mut conn).await?;
        drop(std::mem::replace(&mut self.conn, conn));
        self.active = active;
        self.rotating = rotating;
        self.stats.reopens += 1;
        Ok(())
    }

    /// Commits `records` (appended to the active journal table) and the archive transaction of
    /// every game in `ended` as ONE transaction. It never appends an `End` record of its own:
    /// the shard's stream already carries it.
    ///
    /// Every item is validated before `BEGIN` (codec encoding, id and user ranges, archive
    /// size). An item that can never be stored is set aside and returned in
    /// [`CommitInfo::quarantined`]; the rest of the batch commits. Such errors are never
    /// retried and never returned as `Err`.
    ///
    /// Idempotent for the archive part: an ended game whose `game` row exists is ignored (not
    /// rated again). Journal records are appended again on a replay; recovery tolerates the
    /// duplicates. On `Err` nothing of the batch is visible and the caller may resend the same
    /// batch (see [`StoreError::class`]). SQLITE_BUSY is retried a bounded number of times
    /// (`StoreConfig::busy_retries`), each time after the rollback; FULL and IOERR are not
    /// retried here.
    pub async fn write_batch(
        &mut self,
        records: &[JournalRec],
        ended: &[EndedGame],
    ) -> Result<CommitInfo, StoreError> {
        if records.is_empty() && ended.is_empty() {
            return Ok(CommitInfo::default());
        }
        let mut quarantined = Vec::new();
        let create_high_water = self.encode(records, &mut quarantined);
        let mut accepted = Vec::with_capacity(ended.len());
        for game in ended {
            match validate::ended(game) {
                Ok(archive) => accepted.push((game, archive)),
                Err(reason) => quarantined.push(Quarantined {
                    game_id: game.header.game_id,
                    reason,
                    ended: true,
                }),
            }
        }
        self.stats.quarantined += quarantined.len() as u64;
        if self.rows.is_empty() && accepted.is_empty() {
            return Ok(CommitInfo {
                quarantined,
                ..CommitInfo::default()
            });
        }
        // Validated ids fit i64.
        let high_water = accepted
            .iter()
            .filter_map(|(g, _)| i64::try_from(g.header.game_id).ok())
            .chain(create_high_water)
            .max();

        let begun = Instant::now();
        let mut retries = 0;
        let mut info = loop {
            match self.commit_once(&accepted, high_water).await {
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
        info.quarantined = quarantined;
        self.stats.batches += 1;
        self.stats.records += info.records as u64;
        self.stats.archived += info.archived as u64;
        self.stats.replayed += info.replayed as u64;
        self.stats.rating_failures += info.rating_failures as u64;
        self.stats.busy_retries += u64::from(retries);
        Ok(info)
    }

    /// Encodes every valid record into the scratch buffer (one allocation reused across
    /// batches); an invalid one is pushed to `quarantined`. Returns the largest `Create` id.
    fn encode(
        &mut self,
        records: &[JournalRec],
        quarantined: &mut Vec<Quarantined>,
    ) -> Option<i64> {
        self.rows.clear();
        self.scratch.clear();
        let mut create_high_water = None;
        for rec in records {
            let start = self.scratch.len();
            let encoded = validate::record(rec)
                .and_then(|()| rec.encode(&mut self.scratch).map_err(Into::into))
                .and_then(|()| row_columns(rec));
            let (kind, ply) = match encoded {
                Ok(columns) => columns,
                Err(reason) => {
                    self.scratch.truncate(start);
                    quarantined.push(Quarantined {
                        game_id: rec.game_id(),
                        reason,
                        ended: false,
                    });
                    continue;
                }
            };
            // Validated: the id fits.
            let game_id = i64::try_from(rec.game_id()).unwrap_or(i64::MAX);
            if matches!(rec, JournalRec::Create(_)) {
                create_high_water = create_high_water.max(Some(game_id));
            }
            self.rows.push(Row {
                game_id,
                kind,
                ply,
                start,
                end: self.scratch.len(),
            });
        }
        create_high_water
    }

    /// One attempt: the whole batch in one transaction, rolled back on any error.
    async fn commit_once(
        &mut self,
        ended: &[(&EndedGame, Vec<u8>)],
        high_water: Option<i64>,
    ) -> Result<CommitInfo, StoreError> {
        let mut tx = self.conn.begin_with("BEGIN IMMEDIATE").await?;
        let body = async {
            let mut info = CommitInfo {
                records: self.rows.len(),
                ..CommitInfo::default()
            };
            insert_journal(&mut tx, self.active, &self.rows, &self.scratch).await?;
            for (game, archive) in ended {
                match archive_game(&mut tx, game, archive).await? {
                    Archived::New { rated } => {
                        info.archived += 1;
                        if let Some(rated) = rated {
                            info.rating_failures +=
                                usize::from(rated.result == RatedResult::Failed);
                            info.ratings.push(rated);
                        }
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

/// The `(kind, ply)` columns of a record.
fn row_columns(rec: &JournalRec) -> Result<(i64, i64), QuarantineReason> {
    Ok(match rec {
        JournalRec::Create(_) => (KIND_CREATE, 0),
        JournalRec::Move(m) => (KIND_MOVE, i64::from(m.ply)),
        JournalRec::Snapshot(s) => (
            KIND_SNAPSHOT,
            i64::try_from(s.moves.len()).map_err(|_| QuarantineReason::OutOfRange("plies"))?,
        ),
        JournalRec::End(_) => (KIND_END, 0),
    })
}

/// The rotation state as stored: `(active table, rotating)`.
async fn load_state(conn: &mut SqliteConnection) -> Result<(usize, bool), StoreError> {
    let active = usize::try_from(meta_value(conn, META_ACTIVE).await?)
        .ok()
        .filter(|a| *a < 2)
        .ok_or(StoreError::Corrupt("active journal"))?;
    let rotating = meta_value(conn, META_ROTATING).await? == 1;
    Ok((active, rotating))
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
    use arena_core::codec::MoveRec;

    use super::*;
    use crate::error::ErrorClass;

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

    fn moves(n: u32) -> Vec<JournalRec> {
        (1..=n)
            .map(|ply| {
                JournalRec::Move(MoveRec {
                    game_id: 1,
                    ply,
                    packed_move: 0x1234,
                    clk_after_cs: 1000,
                    recv_ms: 0,
                })
            })
            .collect()
    }

    /// A full disk is retriable and loses nothing; `reopen` rebuilds the connection (here: one
    /// without the injected size cap) and the writer carries on with the stored rotation state.
    #[tokio::test]
    async fn a_full_disk_is_retriable_and_reopen_gives_a_fresh_connection() {
        let dir = tempfile::tempdir().unwrap();
        let cfg = StoreConfig::new(dir.path().join("arena.db"));
        let mut writer = Writer::open(&cfg).await.unwrap();
        writer.write_batch(&moves(10), &[]).await.unwrap();
        writer.begin_rotation().await.unwrap();

        // Fault injection: the database may not grow any more on this connection.
        let pages: i64 = sqlx::query_scalar("PRAGMA page_count")
            .fetch_one(&mut writer.conn)
            .await
            .unwrap();
        sqlx::query(sqlx::AssertSqlSafe(format!(
            "PRAGMA max_page_count = {pages}"
        )))
        .fetch_all(&mut writer.conn)
        .await
        .unwrap();
        let err = writer.write_batch(&moves(3000), &[]).await.unwrap_err();
        assert_eq!(err.class(), ErrorClass::Retriable, "{err:?}");
        assert!(!err.is_busy(), "FULL is not retried inside write_batch");
        assert_eq!(
            writer.stats().batches,
            1,
            "nothing of the failed batch counted"
        );

        writer.reopen().await.unwrap();
        assert_eq!(writer.stats().reopens, 1);
        assert!(writer.rotation_pending() && writer.active_table() == 1);
        let info = writer.write_batch(&moves(3000), &[]).await.unwrap();
        assert_eq!(info.records, 3000);
        let rows: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM journal_1")
            .fetch_one(&mut writer.conn)
            .await
            .unwrap();
        assert_eq!(rows, 3000, "the failed attempt left no rows behind");
    }
}
