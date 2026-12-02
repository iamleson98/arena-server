//! The read side: a pool of `query_only` connections. Every query is a constant with bound
//! parameters.

use arena_core::{
    codec::{CreateRec, Outcome, Status, decode_archive},
    glicko2::{Rating, RatingChange},
};
use sqlx::{Row, SqlitePool, sqlite::SqlitePoolOptions, sqlite::SqliteRow};

use crate::{
    archive::{SELECT_RATING, rating_from_row},
    config::StoreConfig,
    conn,
    error::StoreError,
    pgn,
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
         g.white_before, g.white_rd, g.white_delta, g.black_before, g.black_rd, g.black_delta"
    };
}

const SELECT_GAME: &str = concat!(
    "SELECT ",
    summary_columns!(),
    ", g.archive FROM game g WHERE g.id = ?"
);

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
    " FROM game g WHERE g.id > ? ORDER BY g.id LIMIT ?"
);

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
    })
}

#[derive(Clone)]
pub struct Reader {
    pub(crate) pool: SqlitePool,
}

impl Reader {
    /// Opens the read pool; the database must exist (open the [`Writer`](crate::Writer) first).
    pub async fn open(cfg: &StoreConfig) -> Result<Self, StoreError> {
        let pool = SqlitePoolOptions::new()
            .max_connections(cfg.readers)
            .acquire_timeout(cfg.reader_busy_timeout)
            .connect_with(conn::reader(cfg))
            .await?;
        Ok(Self { pool })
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
        let (moves, clk_cs) = decode_archive(row.try_get::<&[u8], _>(21)?)?;
        Ok(Some(ArchivedGame {
            summary: summary(&row)?,
            moves,
            clk_cs,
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

    /// Games with an id greater than `after`, ascending (ids are time ordered), at most
    /// `limit` (capped at [`MAX_PAGE`]). Continue with the last id.
    pub async fn feed(&self, after: u64, limit: u32) -> Result<Vec<GameSummary>, StoreError> {
        sqlx::query(SELECT_FEED)
            .bind(to_i64(after, "game id")?)
            .bind(i64::from(limit.min(MAX_PAGE)))
            .fetch_all(&self.pool)
            .await?
            .iter()
            .map(summary)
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
