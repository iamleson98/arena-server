//! Plain types shared by the writer, recovery and the read side.

use std::sync::Arc;

use arena_core::{
    codec::{CodecError, CreateRec, Outcome, Status},
    glicko2::RatingChange,
};
use thiserror::Error;

use crate::error::StoreError;

/// Journal `kind` column values (the codec's record tags).
pub(crate) const KIND_CREATE: i64 = 1;
pub(crate) const KIND_MOVE: i64 = 2;
pub(crate) const KIND_SNAPSHOT: i64 = 3;
pub(crate) const KIND_END: i64 = 4;

/// Everything the game-end transaction needs. Slice 7 maps the shard's `Ended` onto it field
/// by field.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EndedGame {
    pub header: CreateRec,
    pub status: Status,
    pub outcome: Outcome,
    pub end_ms: u64,
    pub moves: Vec<u16>,
    /// Clock after each move in centiseconds, same length as `moves`.
    pub clk_cs: Vec<u32>,
    /// Rating hints given at creation, `[white, black]`; they seed users without a rating row.
    /// A value `<= 0` means "no hint" (1500).
    pub rating_hints: [i16; 2],
    /// Display names, `[white, black]`, as the players' tickets carried them; the archive
    /// transaction upserts them into `player`. `None` for a game rebuilt from the journal
    /// (recovery knows no names), which never overwrites a stored name.
    pub names: Option<[Arc<str>; 2]>,
}

/// One side of an applied rating update, as pushed to the players.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RatedSide {
    /// Display rating before the game (after inactivity inflation of the RD).
    pub before: i16,
    /// Display rating after the game.
    pub after: i16,
    /// Display RD after the game.
    pub rd: u16,
    /// `after - before` as stored in the archive row.
    pub delta: i16,
}

/// The rating result of one archived rated game.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RatedResult {
    /// Both rating rows were updated; `[white, black]`.
    Applied([RatedSide; 2]),
    /// The update was refused (`RatingError` or self play); both rating rows are unchanged.
    Failed,
}

/// A rated game archived by a commit, for the rating push (D-57). Casual games and games
/// without a result are not listed; neither are replayed ones.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RatedGame {
    pub game_id: u64,
    pub perf: u8,
    /// `[white, black]`.
    pub users: [u64; 2],
    pub result: RatedResult,
}

/// Why one item of a batch can never be stored. Retrying it cannot help.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Error)]
pub enum QuarantineReason {
    #[error("codec: {0}")]
    Codec(#[from] CodecError),
    /// An id, user or time that does not fit SQLite's signed 64-bit integer.
    #[error("value out of range for {0}")]
    OutOfRange(&'static str),
}

/// An item `write_batch` set aside instead of failing the batch: the rest of the batch was
/// committed. Log it, count it, never resend it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Quarantined {
    pub game_id: u64,
    pub reason: QuarantineReason,
    /// True for an [`EndedGame`] (never archived, never rated); false for a journal record
    /// (never journaled).
    pub ended: bool,
}

/// What a batch did, for the caller's metrics.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct CommitInfo {
    /// Wall time from `BEGIN IMMEDIATE` to `COMMIT` returned, retries included.
    pub latency: std::time::Duration,
    /// Journal rows inserted.
    pub records: usize,
    /// Games archived by this commit.
    pub archived: usize,
    /// Ended games ignored because their archive row already existed.
    pub replayed: usize,
    /// Archived games whose rating update failed (`RatingError` or self play): both rating
    /// rows were left unchanged.
    pub rating_failures: usize,
    /// Every rated game archived by this commit, in batch order (applied and failed alike).
    /// Valid only once the commit returned: a rolled-back attempt reports nothing.
    pub ratings: Vec<RatedGame>,
    /// SQLITE_BUSY retries before the commit succeeded.
    pub retries: u32,
    /// Items set aside because they can never be stored (not part of `records`/`archived`).
    pub quarantined: Vec<Quarantined>,
}

/// Running totals of one writer.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct WriterStats {
    pub batches: u64,
    pub records: u64,
    pub archived: u64,
    pub replayed: u64,
    pub rating_failures: u64,
    pub busy_retries: u64,
    /// Items set aside by `write_batch` (see [`Quarantined`]).
    pub quarantined: u64,
    /// `Writer::reopen` calls that succeeded.
    pub reopens: u64,
    pub rotations_begun: u64,
    pub rotations_finished: u64,
}

/// Stored `rating_state` of an archived game.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RatingOutcome {
    /// Casual game, or no result (aborted, not started).
    Unrated,
    /// Both ratings were updated; `[white, black]`.
    Applied([RatingChange; 2]),
    /// The update was refused; both rating rows were left unchanged.
    Failed,
}

pub(crate) const RATING_UNRATED: i64 = 0;
pub(crate) const RATING_APPLIED: i64 = 1;
pub(crate) const RATING_FAILED: i64 = 2;

/// Inverse of `Status as u8`. A test pins it against the codec's own decoder.
pub(crate) fn status_from_i64(v: i64) -> Result<Status, StoreError> {
    Ok(match v {
        0 => Status::Created,
        1 => Status::Started,
        2 => Status::Aborted,
        3 => Status::Mate,
        4 => Status::Resign,
        5 => Status::Stalemate,
        6 => Status::Timeout,
        7 => Status::DrawAgreed,
        8 => Status::Repetition,
        9 => Status::Abandoned,
        10 => Status::NoStart,
        11 => Status::Fifty,
        12 => Status::Insufficient,
        13 => Status::OutOfTime,
        14 => Status::VariantEnd,
        _ => return Err(StoreError::Corrupt("status")),
    })
}

/// Inverse of `Outcome as u8`.
pub(crate) fn outcome_from_i64(v: i64) -> Result<Outcome, StoreError> {
    Ok(match v {
        0 => Outcome::None,
        1 => Outcome::White,
        2 => Outcome::Black,
        3 => Outcome::Draw,
        _ => return Err(StoreError::Corrupt("outcome")),
    })
}

pub(crate) fn to_i64(v: u64, what: &'static str) -> Result<i64, StoreError> {
    i64::try_from(v).map_err(|_| StoreError::OutOfRange(what))
}

pub(crate) fn from_i64(v: i64, what: &'static str) -> Result<u64, StoreError> {
    u64::try_from(v).map_err(|_| StoreError::Corrupt(what))
}

#[cfg(test)]
mod tests {
    use arena_core::codec::{EndRec, JournalRec};

    use super::*;

    /// The mapping must agree with the codec for every byte, both ways.
    #[test]
    fn status_and_outcome_maps_match_the_codec() {
        for s in 0u8..=40 {
            for o in 0u8..=6 {
                let mut bytes = vec![arena_core::codec::VERSION, 4, 0, s, o, 0];
                let decoded = JournalRec::decode(&bytes);
                bytes.clear();
                match decoded {
                    Ok(JournalRec::End(EndRec {
                        status, outcome, ..
                    })) => {
                        assert_eq!(status_from_i64(i64::from(s)).unwrap(), status);
                        assert_eq!(outcome_from_i64(i64::from(o)).unwrap(), outcome);
                        assert_eq!(status as u8, s);
                        assert_eq!(outcome as u8, o);
                    }
                    _ => assert!(
                        status_from_i64(i64::from(s)).is_err()
                            || outcome_from_i64(i64::from(o)).is_err()
                    ),
                }
            }
        }
    }
}
