//! The persisted deny list (D-63): the `ban` table. The writer sets and lifts bans, one
//! transaction per call; the reader lists the bans in force when the server starts.

use sqlx::{Connection, Row};

use crate::{
    error::StoreError,
    reader::Reader,
    types::{from_i64, to_i64},
    writer::Writer,
};

const UPSERT_BAN: &str = "INSERT INTO ban(user_id, until_ms, created_ms) VALUES (?, ?, ?) \
    ON CONFLICT(user_id) DO UPDATE SET until_ms = excluded.until_ms, \
    created_ms = excluded.created_ms";
const DELETE_BAN: &str = "DELETE FROM ban WHERE user_id = ?";
const PRUNE_BANS: &str = "DELETE FROM ban WHERE until_ms <= ?";
const SELECT_BANS: &str = "SELECT user_id, until_ms FROM ban WHERE until_ms > ? ORDER BY user_id";

/// One change of the deny list.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BanOp {
    /// Refuse `user` until `until_ms` (Unix ms), replacing an earlier ban of the user. An
    /// `until_ms` beyond `i64::MAX` (`u64::MAX`: for good) is stored as `i64::MAX`.
    Set {
        user: u64,
        until_ms: u64,
        created_ms: u64,
    },
    /// Lift the ban of `user`; nothing happens without one.
    Lift { user: u64 },
}

/// Unix ms as stored: past `i64::MAX` it is `i64::MAX`, which is for good all the same.
fn stored_ms(ms: u64) -> i64 {
    i64::try_from(ms).unwrap_or(i64::MAX)
}

impl Writer {
    /// Applies `ops` in order in ONE transaction. On `Err` none of them is visible and the
    /// caller may send them again (setting and lifting are idempotent). SQLITE_BUSY is retried
    /// as in [`Writer::write_batch`].
    pub async fn write_bans(&mut self, ops: &[BanOp]) -> Result<(), StoreError> {
        if ops.is_empty() {
            return Ok(());
        }
        let mut retries = 0;
        loop {
            match self.bans_once(ops).await {
                Ok(()) => return Ok(()),
                Err(e) if e.is_busy() => {
                    if retries >= self.busy_retries {
                        return Err(StoreError::Busy { retries });
                    }
                    retries += 1;
                    tokio::time::sleep(self.busy_backoff * retries).await;
                }
                Err(e) => return Err(e),
            }
        }
    }

    async fn bans_once(&mut self, ops: &[BanOp]) -> Result<(), StoreError> {
        let mut tx = self.conn.begin_with("BEGIN IMMEDIATE").await?;
        let body = async {
            for op in ops {
                match *op {
                    BanOp::Set {
                        user,
                        until_ms,
                        created_ms,
                    } => {
                        sqlx::query(UPSERT_BAN)
                            .bind(to_i64(user, "user id")?)
                            .bind(stored_ms(until_ms))
                            .bind(stored_ms(created_ms))
                            .execute(&mut *tx)
                            .await?;
                    }
                    BanOp::Lift { user } => {
                        sqlx::query(DELETE_BAN)
                            .bind(to_i64(user, "user id")?)
                            .execute(&mut *tx)
                            .await?;
                    }
                }
            }
            Ok::<_, StoreError>(())
        }
        .await;
        match body {
            Ok(()) => {
                tx.commit().await?;
                Ok(())
            }
            Err(e) => {
                let _ = tx.rollback().await;
                Err(e)
            }
        }
    }

    /// Deletes the bans that ended by `now_ms`; how many there were.
    pub async fn prune_bans(&mut self, now_ms: u64) -> Result<u64, StoreError> {
        let done = sqlx::query(PRUNE_BANS)
            .bind(stored_ms(now_ms))
            .execute(&mut self.conn)
            .await?;
        Ok(done.rows_affected())
    }
}

impl Reader {
    /// The bans in force at `now_ms`, `(user, until_ms)` by user id.
    pub async fn bans(&self, now_ms: u64) -> Result<Vec<(u64, u64)>, StoreError> {
        sqlx::query(SELECT_BANS)
            .bind(stored_ms(now_ms))
            .fetch_all(&self.pool)
            .await?
            .iter()
            .map(|row| {
                Ok((
                    from_i64(row.try_get(0)?, "ban user")?,
                    from_i64(row.try_get(1)?, "ban until")?,
                ))
            })
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{Store, StoreConfig};

    #[tokio::test]
    async fn bans_are_set_replaced_lifted_and_pruned_across_a_reopen() {
        let dir = tempfile::tempdir().unwrap();
        let cfg = StoreConfig::new(dir.path().join("arena.db"));
        let set = |user, until_ms| BanOp::Set {
            user,
            until_ms,
            created_ms: 5,
        };
        {
            let mut store = Store::open(&cfg).await.unwrap();
            store.writer.write_bans(&[]).await.unwrap();
            store
                .writer
                .write_bans(&[set(1, 100), set(2, u64::MAX), set(3, 300), set(1, 200)])
                .await
                .unwrap();
            store
                .writer
                .write_bans(&[BanOp::Lift { user: 3 }, BanOp::Lift { user: 9 }])
                .await
                .unwrap();
            // A user id out of range fails the whole call: nothing of it is stored.
            let bad = [set(4, 400), set(u64::MAX, 1)];
            assert!(store.writer.write_bans(&bad).await.is_err());
        }
        let mut store = Store::open(&cfg).await.unwrap();
        let max = i64::MAX as u64;
        assert_eq!(store.reader.bans(0).await.unwrap(), [(1, 200), (2, max)]);
        assert_eq!(store.reader.bans(200).await.unwrap(), [(2, max)], "ended");
        assert_eq!(store.writer.prune_bans(200).await.unwrap(), 1);
        assert_eq!(store.reader.bans(0).await.unwrap(), [(2, max)]);
    }
}
