//! The game-end part of a batch transaction: archive row, `user_game` rows, Glicko-2 update.

use arena_core::{
    codec::Outcome,
    glicko2::{
        DEFAULT_RATING, RATING_FLOOR, RATING_MAX, Rating, RatingChange, Score, Update, update_pair,
    },
};
use sqlx::{Row, SqliteConnection};

use crate::{
    error::StoreError,
    types::{EndedGame, RATING_APPLIED, RATING_FAILED, RATING_UNRATED, from_i64, to_i64},
};

pub(crate) const GAME_EXISTS: &str = "SELECT 1 FROM game WHERE id = ?";

const INSERT_GAME: &str = "INSERT INTO game(id, white, black, initial_cs, increment_cs, rated, perf, \
    flags, source_id, start_ms, end_ms, status, outcome, plies, rating_state, white_before, \
    white_rd, white_delta, black_before, black_rd, black_delta, archive, feed_seq) \
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)";

/// The next feed sequence number. It runs inside the writer's transaction, so a rollback gives
/// the number back and commit order equals seq order.
const NEXT_FEED_SEQ: &str =
    "UPDATE meta SET value = value + 1 WHERE key = 'feed_seq' RETURNING value";

/// `OR IGNORE`: a game against oneself would repeat the primary key and must not fail the batch.
const INSERT_USER_GAMES: &str =
    "INSERT OR IGNORE INTO user_game(user_id, ended_ms, game_id) VALUES (?,?,?),(?,?,?)";

pub(crate) const SELECT_RATING: &str =
    "SELECT mu_display, rd, sigma, nb, last_ms FROM rating WHERE user_id = ? AND perf = ?";

const UPSERT_RATING: &str = "INSERT INTO rating(user_id, perf, mu_display, rd, sigma, nb, last_ms) \
    VALUES (?,?,?,?,?,?,?) \
    ON CONFLICT(user_id, perf) DO UPDATE SET mu_display = excluded.mu_display, rd = excluded.rd, \
    sigma = excluded.sigma, nb = excluded.nb, last_ms = excluded.last_ms";

/// What happened to one ended game.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Archived {
    /// Archived; `rating_failed` when the rating update was refused.
    New { rating_failed: bool },
    /// The archive row already existed: nothing was written.
    Replayed,
}

enum Plan {
    Unrated,
    Failed,
    Applied(Update, Update),
}

pub(crate) fn rating_from_row(row: &sqlx::sqlite::SqliteRow) -> Result<Rating, StoreError> {
    Ok(Rating {
        mu_display: row.try_get(0)?,
        rd: row.try_get(1)?,
        sigma: row.try_get(2)?,
        nb: u32::try_from(row.try_get::<i64, _>(3)?)
            .map_err(|_| StoreError::Corrupt("rating nb"))?,
        last_ms: from_i64(row.try_get(4)?, "rating last_ms")?,
    })
}

/// The rating a user without a row starts from: the creation hint, else 1500.
fn seed(hint: i16) -> Rating {
    let mu = if hint <= 0 {
        DEFAULT_RATING
    } else {
        f64::from(hint).clamp(RATING_FLOOR, RATING_MAX)
    };
    Rating {
        mu_display: mu,
        ..Rating::initial()
    }
}

fn white_score(outcome: Outcome) -> Option<Score> {
    match outcome {
        Outcome::White => Some(Score::Win),
        Outcome::Black => Some(Score::Loss),
        Outcome::Draw => Some(Score::Draw),
        Outcome::None => None,
    }
}

async fn load_rating(
    conn: &mut SqliteConnection,
    user: i64,
    perf: i64,
) -> Result<Option<Rating>, StoreError> {
    sqlx::query(SELECT_RATING)
        .bind(user)
        .bind(perf)
        .fetch_optional(conn)
        .await?
        .map(|row| rating_from_row(&row))
        .transpose()
}

/// Reads the two rows (a missing one is seeded in memory only) and computes both updates.
/// Nothing is written here, so a refused update leaves every rating row untouched.
async fn plan(
    conn: &mut SqliteConnection,
    ended: &EndedGame,
    white: i64,
    black: i64,
) -> Result<Plan, StoreError> {
    let Some(score) = white_score(ended.outcome).filter(|_| ended.header.rated) else {
        return Ok(Plan::Unrated);
    };
    if white == black {
        tracing::warn!(game = ended.header.game_id, "rated game against oneself");
        return Ok(Plan::Failed);
    }
    let perf = i64::from(ended.header.perf);
    let w = load_rating(conn, white, perf)
        .await?
        .unwrap_or_else(|| seed(ended.rating_hints[0]));
    let b = load_rating(conn, black, perf)
        .await?
        .unwrap_or_else(|| seed(ended.rating_hints[1]));
    match update_pair(&w, &b, score, ended.end_ms) {
        Ok((uw, ub)) => Ok(Plan::Applied(uw, ub)),
        Err(error) => {
            tracing::warn!(game = ended.header.game_id, %error, "rating update refused");
            Ok(Plan::Failed)
        }
    }
}

async fn store_rating(
    conn: &mut SqliteConnection,
    user: i64,
    perf: i64,
    rating: &Rating,
) -> Result<(), StoreError> {
    sqlx::query(UPSERT_RATING)
        .bind(user)
        .bind(perf)
        .bind(rating.mu_display)
        .bind(rating.rd)
        .bind(rating.sigma)
        .bind(i64::from(rating.nb))
        .bind(to_i64(rating.last_ms, "rating last_ms")?)
        .execute(conn)
        .await?;
    Ok(())
}

fn change_columns(change: Option<&RatingChange>) -> [Option<i64>; 3] {
    match change {
        Some(c) => [
            Some(i64::from(c.before)),
            Some(i64::from(c.rd_before)),
            Some(i64::from(c.delta)),
        ],
        None => [None; 3],
    }
}

/// Archives one ended game inside the caller's transaction. `archive` is the encoded
/// moves-and-clocks blob.
pub(crate) async fn archive_game(
    conn: &mut SqliteConnection,
    ended: &EndedGame,
    archive: &[u8],
) -> Result<Archived, StoreError> {
    let h = &ended.header;
    let id = to_i64(h.game_id, "game id")?;
    if sqlx::query(GAME_EXISTS)
        .bind(id)
        .fetch_optional(&mut *conn)
        .await?
        .is_some()
    {
        return Ok(Archived::Replayed);
    }
    let white = to_i64(h.white, "user id")?;
    let black = to_i64(h.black, "user id")?;
    let end_ms = to_i64(ended.end_ms, "end_ms")?;
    let perf = i64::from(h.perf);
    let plan = plan(conn, ended, white, black).await?;
    let feed_seq: i64 = sqlx::query_scalar(NEXT_FEED_SEQ)
        .fetch_one(&mut *conn)
        .await?;
    let (state, white_cols, black_cols) = match &plan {
        Plan::Unrated => (RATING_UNRATED, [None; 3], [None; 3]),
        Plan::Failed => (RATING_FAILED, [None; 3], [None; 3]),
        Plan::Applied(w, b) => (
            RATING_APPLIED,
            change_columns(Some(&w.change)),
            change_columns(Some(&b.change)),
        ),
    };
    sqlx::query(INSERT_GAME)
        .bind(id)
        .bind(white)
        .bind(black)
        .bind(i64::from(h.initial_cs))
        .bind(i64::from(h.increment_cs))
        .bind(h.rated)
        .bind(perf)
        .bind(i64::from(h.flags))
        .bind(to_i64(h.source_id, "source id")?)
        .bind(to_i64(h.start_ms, "start_ms")?)
        .bind(end_ms)
        .bind(i64::from(ended.status as u8))
        .bind(i64::from(ended.outcome as u8))
        .bind(i64::try_from(ended.moves.len()).map_err(|_| StoreError::OutOfRange("plies"))?)
        .bind(state)
        .bind(white_cols[0])
        .bind(white_cols[1])
        .bind(white_cols[2])
        .bind(black_cols[0])
        .bind(black_cols[1])
        .bind(black_cols[2])
        .bind(archive)
        .bind(feed_seq)
        .execute(&mut *conn)
        .await?;
    sqlx::query(INSERT_USER_GAMES)
        .bind(white)
        .bind(end_ms)
        .bind(id)
        .bind(black)
        .bind(end_ms)
        .bind(id)
        .execute(&mut *conn)
        .await?;
    if let Plan::Applied(w, b) = &plan {
        store_rating(conn, white, perf, &w.new).await?;
        store_rating(conn, black, perf, &b.new).await?;
    }
    Ok(Archived::New {
        rating_failed: matches!(plan, Plan::Failed),
    })
}
