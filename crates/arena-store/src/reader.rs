//! The read side: a pool of `query_only` connections. Every query is a constant with bound
//! parameters.

use std::{collections::HashMap, path::PathBuf, time::Duration};

use arena_core::{
    codec::{CreateRec, Outcome, Status, decode_archive},
    glicko2::{Rating, RatingChange},
    season::SeasonRow,
};
use sqlx::{Row, SqlitePool, sqlite::SqlitePoolOptions, sqlite::SqliteRow};

use crate::{
    archive::{SELECT_RATING, rating_from_row},
    checkpoint::TruncatePause,
    config::StoreConfig,
    conn,
    error::StoreError,
    files, pgn,
    recovery::{self, Recovery},
    types::{
        RATING_APPLIED, RATING_FAILED, RATING_UNRATED, RatingOutcome, from_i64, outcome_from_i64,
        status_from_i64, to_i64,
    },
};

/// Largest page any listing returns.
pub const MAX_PAGE: u32 = 200;

macro_rules! summary_columns {
    () => {
        "g.id, g.white, g.black, g.initial_cs, g.increment_cs, g.rated, g.perf, g.flags, \
         g.source_id, g.start_ms, g.end_ms, g.status, g.outcome, g.plies, g.rating_state, \
         g.white_before, g.white_rd, g.white_delta, g.black_before, g.black_rd, g.black_delta, \
         g.feed_seq"
    };
}

const SELECT_GAME: &str = concat!(
    "SELECT ",
    summary_columns!(),
    ", g.archive FROM game g WHERE g.id = ?"
);

/// The result of one archived game, nothing else: what a late `sub` is answered with.
const SELECT_END: &str =
    "SELECT status, outcome, plies, initial_cs, archive FROM game WHERE id = ?";

/// Newest first; the cursor is the last `(ended_ms, game_id)` of the previous page.
const SELECT_USER_GAMES: &str = concat!(
    "SELECT ",
    summary_columns!(),
    " FROM user_game u JOIN game g ON g.id = u.game_id \
     WHERE u.user_id = ?1 AND (u.ended_ms, u.game_id) < (?2, ?3) \
     ORDER BY u.ended_ms DESC, u.game_id DESC LIMIT ?4"
);

const SELECT_FEED: &str = concat!(
    "SELECT ",
    summary_columns!(),
    " FROM game g WHERE g.feed_seq > ? ORDER BY g.feed_seq LIMIT ?"
);

/// [`SELECT_FEED`] with the archive column, in [`SELECT_GAME`] order.
const SELECT_FEED_GAMES: &str = concat!(
    "SELECT ",
    summary_columns!(),
    ", g.archive FROM game g WHERE g.feed_seq > ? ORDER BY g.feed_seq LIMIT ?"
);

/// Largest page [`Reader::season_rows`] returns.
pub const MAX_SEASON_PAGE: u32 = 5000;

/// Default for [`LeaderboardQuery::scan_cap`].
pub const LEADERBOARD_SCAN: u32 = 5000;

/// Most users one [`Reader::names`] query binds; longer lists are split.
const NAMES_CHUNK: usize = 500;

/// The best `?2` ratings of perf `?1` in index order (`rating_by_perf`), then filtered, so the
/// cost is bounded by the scan cap whatever the filters drop.
/// The rating columns come first, in [`rating_from_row`] order.
const SELECT_LEADERBOARD: &str = "SELECT r.mu_display, r.rd, r.sigma, r.nb, r.last_ms, r.user_id, \
    p.name FROM (SELECT user_id, mu_display, rd, sigma, nb, last_ms FROM rating \
    WHERE perf = ?1 ORDER BY mu_display DESC LIMIT ?2) r \
    LEFT JOIN player p ON p.user_id = r.user_id \
    WHERE r.nb >= ?3 AND r.rd <= ?4 AND r.last_ms >= ?5 \
    ORDER BY r.mu_display DESC, r.user_id LIMIT ?6";

const SELECT_SEASON_ROWS: &str = "SELECT feed_seq, id, white, black, perf, rated, flags, plies, \
    start_ms, end_ms, outcome, initial_cs, increment_cs FROM game WHERE feed_seq > ? \
    ORDER BY feed_seq LIMIT ?";

/// The cursor before the first game that ended at or after `?`; with no such game, the newest
/// feed sequence (every later game is archived after it). `INDEXED BY`: without it the planner
/// walks the `feed_seq` index from the oldest game, which reads every game before the season.
/// `game_by_end` covers `(end_ms, feed_seq)`: the search never reads a game row.
const SELECT_SEASON_CURSOR: &str = "SELECT COALESCE(\
    (SELECT MIN(feed_seq) - 1 FROM game INDEXED BY game_by_end WHERE end_ms >= ?), \
    (SELECT value FROM meta WHERE key = 'feed_seq'))";

/// `?` is a JSON array of user ids: one constant statement for any list length.
const SELECT_NAMES: &str =
    "SELECT user_id, name FROM player WHERE user_id IN (SELECT value FROM json_each(?))";

/// Position in a user's game list: the last item of the previous page.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct GameCursor {
    pub ended_ms: u64,
    pub game_id: u64,
}

/// An archived game without its moves.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GameSummary {
    pub header: CreateRec,
    pub status: Status,
    pub outcome: Outcome,
    pub end_ms: u64,
    pub plies: u32,
    pub rating: RatingOutcome,
    /// Commit order of the archive transaction: the position in [`Reader::feed`].
    pub feed_seq: u64,
}

impl GameSummary {
    /// The cursor that continues the listing after this game.
    pub fn cursor(&self) -> GameCursor {
        GameCursor {
            ended_ms: self.end_ms,
            game_id: self.header.game_id,
        }
    }
}

/// The result of an archived game, without its moves and rating (see [`Reader::game_result`]).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct GameEnd {
    pub status: Status,
    pub outcome: Outcome,
    pub plies: u32,
    /// Each side's clock after its last move (the initial time while it has not moved), in
    /// centiseconds. Time spent after that move is not archived.
    pub white_cs: u32,
    pub black_cs: u32,
}

/// Filters of [`Reader::leaderboard`].
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct LeaderboardQuery {
    pub perf: u8,
    /// Fewest rated games (`nb`).
    pub min_games: u32,
    /// Highest stored RD (as of the user's last rated game, not inflated since).
    pub max_rd: f64,
    /// Last rated game at or after this UTC ms.
    pub active_since_ms: u64,
    /// Most rows returned, capped at [`MAX_PAGE`].
    pub limit: u32,
    /// How many of the best ratings of the perf are read before filtering
    /// ([`LEADERBOARD_SCAN`] by default): a user ranked below it is never listed.
    pub scan_cap: u32,
}

/// One row of [`Reader::leaderboard`].
#[derive(Debug, Clone, PartialEq)]
pub struct LeaderRow {
    /// 1 for the best listed user; consecutive.
    pub rank: u32,
    pub user: u64,
    /// Last known display name; `None` when no named game of the user was archived.
    pub name: Option<String>,
    pub rating: Rating,
}

/// An archived game with its decoded moves and clocks.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ArchivedGame {
    pub summary: GameSummary,
    pub moves: Vec<u16>,
    /// Clock after each move in centiseconds.
    pub clk_cs: Vec<u32>,
}

fn small<T: TryFrom<i64>>(v: i64, what: &'static str) -> Result<T, StoreError> {
    T::try_from(v).map_err(|_| StoreError::Corrupt(what))
}

fn change(row: &SqliteRow, at: usize) -> Result<RatingChange, StoreError> {
    let col = |i: usize| {
        row.try_get::<Option<i64>, _>(at + i)
            .map_err(StoreError::from)
    };
    let (Some(before), Some(rd), Some(delta)) = (col(0)?, col(1)?, col(2)?) else {
        return Err(StoreError::Corrupt("rating change is null"));
    };
    Ok(RatingChange {
        before: small(before, "rating before")?,
        rd_before: small(rd, "rating rd")?,
        delta: small(delta, "rating delta")?,
    })
}

/// A row of [`SELECT_GAME`] or [`SELECT_FEED_GAMES`]: the summary columns, then the archive.
fn archived(row: &SqliteRow) -> Result<ArchivedGame, StoreError> {
    let (moves, clk_cs) = decode_archive(row.try_get::<&[u8], _>(22)?)?;
    Ok(ArchivedGame {
        summary: summary(row)?,
        moves,
        clk_cs,
    })
}

fn summary(row: &SqliteRow) -> Result<GameSummary, StoreError> {
    let get = |i: usize, what: &'static str| -> Result<u64, StoreError> {
        from_i64(row.try_get(i)?, what)
    };
    let header = CreateRec {
        game_id: get(0, "game id")?,
        white: get(1, "white")?,
        black: get(2, "black")?,
        initial_cs: small(row.try_get(3)?, "initial_cs")?,
        increment_cs: small(row.try_get(4)?, "increment_cs")?,
        rated: row.try_get(5)?,
        perf: small(row.try_get(6)?, "perf")?,
        flags: small(row.try_get(7)?, "flags")?,
        source_id: get(8, "source id")?,
        start_ms: get(9, "start_ms")?,
    };
    let rating = match row.try_get::<i64, _>(14)? {
        RATING_UNRATED => RatingOutcome::Unrated,
        RATING_APPLIED => RatingOutcome::Applied([change(row, 15)?, change(row, 18)?]),
        RATING_FAILED => RatingOutcome::Failed,
        _ => return Err(StoreError::Corrupt("rating state")),
    };
    Ok(GameSummary {
        header,
        status: status_from_i64(row.try_get(11)?)?,
        outcome: outcome_from_i64(row.try_get(12)?)?,
        end_ms: get(10, "end_ms")?,
        plies: small(row.try_get(13)?, "plies")?,
        rating,
        feed_seq: get(21, "feed seq")?,
    })
}

fn season_row(row: &SqliteRow) -> Result<SeasonRow, StoreError> {
    let get = |i: usize, what: &'static str| -> Result<u64, StoreError> {
        from_i64(row.try_get(i)?, what)
    };
    Ok(SeasonRow {
        feed_seq: get(0, "feed seq")?,
        game_id: get(1, "game id")?,
        white: get(2, "white")?,
        black: get(3, "black")?,
        perf: small(row.try_get(4)?, "perf")?,
        rated: row.try_get(5)?,
        flags: small(row.try_get(6)?, "flags")?,
        plies: small(row.try_get(7)?, "plies")?,
        initial_cs: small(row.try_get(11)?, "initial_cs")?,
        increment_cs: small(row.try_get(12)?, "increment_cs")?,
        start_ms: get(8, "start_ms")?,
        end_ms: get(9, "end_ms")?,
        outcome: outcome_from_i64(row.try_get(10)?)?,
    })
}

#[derive(Clone)]
pub struct Reader {
    pub(crate) pool: SqlitePool,
    path: PathBuf,
    busy_timeout: Duration,
}

impl Reader {
    /// Opens the read pool; the database must exist (open the [`Writer`](crate::Writer) first).
    pub async fn open(cfg: &StoreConfig) -> Result<Self, StoreError> {
        let pool = SqlitePoolOptions::new()
            .max_connections(cfg.readers)
            .acquire_timeout(cfg.reader_busy_timeout)
            .connect_with(conn::reader(cfg))
            .await?;
        Ok(Self {
            pool,
            path: cfg.path.clone(),
            busy_timeout: cfg.reader_busy_timeout,
        })
    }

    /// Writes a consistent copy of the database to the new file `dest` (`VACUUM INTO` on a
    /// dedicated read-only connection: it fails on the `query_only` pool). Writes continue
    /// meanwhile; the copy holds every game committed before the call. The file is created
    /// with mode 0600 and must not exist. The `pause` guard (from
    /// [`Checkpointer::pause_truncate`](crate::Checkpointer::pause_truncate)) keeps the WAL from
    /// being reset under the copy; hold it until this returns.
    pub async fn backup_to(
        &self,
        dest: &std::path::Path,
        _pause: &TruncatePause,
    ) -> Result<(), StoreError> {
        use sqlx::{ConnectOptions, Connection};
        let dest_str = dest.to_str().ok_or_else(|| {
            std::io::Error::new(std::io::ErrorKind::InvalidInput, "backup path is not utf-8")
        })?;
        files::create_private(dest, true)?;
        let result = async {
            let mut conn = conn::backup(&self.path, self.busy_timeout)
                .connect()
                .await?;
            let done = sqlx::query("VACUUM INTO ?")
                .bind(dest_str)
                .execute(&mut conn)
                .await;
            let _ = conn.close().await;
            done.map(drop)
        }
        .await;
        if result.is_err() {
            let _ = std::fs::remove_file(dest);
        }
        Ok(result?)
    }

    /// An archived game with its moves and clocks.
    pub async fn game(&self, id: u64) -> Result<Option<ArchivedGame>, StoreError> {
        let Some(row) = sqlx::query(SELECT_GAME)
            .bind(to_i64(id, "game id")?)
            .fetch_optional(&self.pool)
            .await?
        else {
            return Ok(None);
        };
        archived(&row).map(Some)
    }

    /// The result of an archived game: status, outcome, plies and each side's last clock; `None`
    /// when the game is not archived. Cheaper than [`Reader::game`]: one column set, no
    /// summary, no rating.
    pub async fn game_result(&self, id: u64) -> Result<Option<GameEnd>, StoreError> {
        let Some(row) = sqlx::query(SELECT_END)
            .bind(to_i64(id, "game id")?)
            .fetch_optional(&self.pool)
            .await?
        else {
            return Ok(None);
        };
        let initial: u32 = small(row.try_get(3)?, "initial_cs")?;
        let (_, clk_cs) = decode_archive(row.try_get::<&[u8], _>(4)?)?;
        let plies: u32 = small(row.try_get(2)?, "plies")?;
        // `clk_cs[i]` is the mover's clock after ply `i + 1`: white moves at even indices.
        let last = |parity: usize| {
            clk_cs
                .iter()
                .enumerate()
                .rev()
                .find(|(i, _)| i % 2 == parity)
                .map_or(initial, |(_, &cs)| cs)
        };
        Ok(Some(GameEnd {
            status: status_from_i64(row.try_get(0)?)?,
            outcome: outcome_from_i64(row.try_get(1)?)?,
            plies,
            white_cs: last(0),
            black_cs: last(1),
        }))
    }

    /// A user's games, newest first, at most `limit` (capped at [`MAX_PAGE`]). Pass the
    /// [`GameSummary::cursor`] of the last game of the previous page as `after`.
    pub async fn user_games(
        &self,
        user: u64,
        after: Option<GameCursor>,
        limit: u32,
    ) -> Result<Vec<GameSummary>, StoreError> {
        let (ended, id) = match after {
            Some(c) => (to_i64(c.ended_ms, "cursor")?, to_i64(c.game_id, "cursor")?),
            None => (i64::MAX, i64::MAX),
        };
        sqlx::query(SELECT_USER_GAMES)
            .bind(to_i64(user, "user id")?)
            .bind(ended)
            .bind(id)
            .bind(i64::from(limit.min(MAX_PAGE)))
            .fetch_all(&self.pool)
            .await?
            .iter()
            .map(summary)
            .collect()
    }

    /// Games archived after feed sequence `after_seq` (0 for the start), in commit order, at
    /// most `limit` (capped at [`MAX_PAGE`]). Continue with the last [`GameSummary::feed_seq`].
    /// Game ids are ordered by creation, not by end, so they cannot be the cursor: a game that
    /// ends later never appears behind a cursor that already passed it.
    pub async fn feed(&self, after_seq: u64, limit: u32) -> Result<Vec<GameSummary>, StoreError> {
        sqlx::query(SELECT_FEED)
            .bind(to_i64(after_seq, "feed seq")?)
            .bind(i64::from(limit.min(MAX_PAGE)))
            .fetch_all(&self.pool)
            .await?
            .iter()
            .map(summary)
            .collect()
    }

    /// [`Reader::feed`] with each game's moves and clocks, read from the same row in the same
    /// query.
    pub async fn feed_games(
        &self,
        after_seq: u64,
        limit: u32,
    ) -> Result<Vec<ArchivedGame>, StoreError> {
        sqlx::query(SELECT_FEED_GAMES)
            .bind(to_i64(after_seq, "feed seq")?)
            .bind(i64::from(limit.min(MAX_PAGE)))
            .fetch_all(&self.pool)
            .await?
            .iter()
            .map(archived)
            .collect()
    }

    /// The stored rating of `user` in `perf`.
    pub async fn rating(&self, user: u64, perf: u8) -> Result<Option<Rating>, StoreError> {
        sqlx::query(SELECT_RATING)
            .bind(to_i64(user, "user id")?)
            .bind(i64::from(perf))
            .fetch_optional(&self.pool)
            .await?
            .map(|row| rating_from_row(&row))
            .transpose()
    }

    /// The best ratings of a perf that pass the filters, best first (rating desc, then user id),
    /// with each user's last known name. Reads at most `scan_cap` rating rows.
    pub async fn leaderboard(&self, q: &LeaderboardQuery) -> Result<Vec<LeaderRow>, StoreError> {
        let rows = sqlx::query(SELECT_LEADERBOARD)
            .bind(i64::from(q.perf))
            .bind(i64::from(q.scan_cap))
            .bind(i64::from(q.min_games))
            .bind(q.max_rd)
            .bind(to_i64(q.active_since_ms, "active since")?)
            .bind(i64::from(q.limit.min(MAX_PAGE)))
            .fetch_all(&self.pool)
            .await?;
        rows.iter()
            .zip(1u32..)
            .map(|(row, rank)| {
                Ok(LeaderRow {
                    rank,
                    user: from_i64(row.try_get(5)?, "user id")?,
                    name: row.try_get(6)?,
                    rating: rating_from_row(row)?,
                })
            })
            .collect()
    }

    /// What the season fold reads of every game archived after `after_seq`, in commit order, at
    /// most `limit` (capped at [`MAX_SEASON_PAGE`]). Continue with the last
    /// [`SeasonRow::feed_seq`]; a short page means the fold caught up.
    pub async fn season_rows(
        &self,
        after_seq: u64,
        limit: u32,
    ) -> Result<Vec<SeasonRow>, StoreError> {
        sqlx::query(SELECT_SEASON_ROWS)
            .bind(to_i64(after_seq, "feed seq")?)
            .bind(i64::from(limit.min(MAX_SEASON_PAGE)))
            .fetch_all(&self.pool)
            .await?
            .iter()
            .map(season_row)
            .collect()
    }

    /// Where a season replay starts reading ([`Reader::season_rows`]'s `after_seq`): just
    /// before the first archived game that ended at or after `start_ms`. A counted game started
    /// at or after the season start, so it also ended after it and is never skipped. With no
    /// such game yet, the newest feed sequence.
    pub async fn season_cursor(&self, start_ms: u64) -> Result<u64, StoreError> {
        let seq: i64 = sqlx::query_scalar(SELECT_SEASON_CURSOR)
            .bind(to_i64(start_ms, "season start")?)
            .fetch_one(&self.pool)
            .await?;
        from_i64(seq, "feed seq")
    }

    /// The stored display names of `users`; a user without one is absent from the map.
    pub async fn names(&self, users: &[u64]) -> Result<HashMap<u64, String>, StoreError> {
        let mut out = HashMap::with_capacity(users.len());
        for chunk in users.chunks(NAMES_CHUNK) {
            let mut ids = String::from("[");
            for (i, user) in chunk.iter().enumerate() {
                if i > 0 {
                    ids.push(',');
                }
                ids.push_str(&to_i64(*user, "user id")?.to_string());
            }
            ids.push(']');
            let rows = sqlx::query(SELECT_NAMES)
                .bind(ids)
                .fetch_all(&self.pool)
                .await?;
            for row in &rows {
                out.insert(from_i64(row.try_get(0)?, "user id")?, row.try_get(1)?);
            }
        }
        Ok(out)
    }

    /// The game as PGN, with `[%clk]` comments.
    pub async fn pgn(&self, id: u64) -> Result<Option<String>, StoreError> {
        self.game(id)
            .await?
            .map(|game| pgn::assemble(&game))
            .transpose()
    }

    /// Rebuilds the live games from the journal (see [`Recovery`]).
    pub async fn recover(&self) -> Result<Recovery, StoreError> {
        recovery::recover(&self.pool).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{Store, StoreConfig};

    /// The `detail` lines of `EXPLAIN QUERY PLAN` for `sql`.
    async fn plan(pool: &SqlitePool, sql: &str) -> Vec<String> {
        sqlx::query(sqlx::AssertSqlSafe(format!("EXPLAIN QUERY PLAN {sql}")))
            .bind(0_i64)
            .bind(1_i64)
            .fetch_all(pool)
            .await
            .unwrap()
            .iter()
            .map(|row| row.get::<String, _>("detail"))
            .collect()
    }

    #[tokio::test]
    async fn the_season_reads_are_index_searches_and_the_cursor_never_reads_a_game_row() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(&StoreConfig::new(dir.path().join("arena.db")))
            .await
            .unwrap();
        let cursor = plan(&store.reader.pool, SELECT_SEASON_CURSOR).await;
        assert!(
            cursor
                .iter()
                .any(|d| d == "SEARCH game USING COVERING INDEX game_by_end (end_ms>?)"),
            "{cursor:?}"
        );
        let rows = plan(&store.reader.pool, SELECT_SEASON_ROWS).await;
        assert!(
            rows.iter()
                .any(|d| d.starts_with("SEARCH game USING INDEX") && d.ends_with("(feed_seq>?)")),
            "{rows:?}"
        );
        assert!(!rows.iter().any(|d| d.contains("TEMP B-TREE")), "{rows:?}");
    }
}
