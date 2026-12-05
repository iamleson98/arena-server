//! Total validation of a batch item before `BEGIN`: whatever fails here can never be stored, so
//! it is set aside instead of poisoning the batch (and is never retried).

use arena_core::codec::{CodecError, CreateRec, JournalRec, MAX_ARCHIVE_BYTES, encode_archive};

use crate::types::{EndedGame, QuarantineReason};

fn fits(v: u64, what: &'static str) -> Result<(), QuarantineReason> {
    i64::try_from(v)
        .map(|_| ())
        .map_err(|_| QuarantineReason::OutOfRange(what))
}

/// Every id, user and time of a game header must fit SQLite's signed integer.
pub(crate) fn header(h: &CreateRec) -> Result<(), QuarantineReason> {
    fits(h.game_id, "game id")?;
    fits(h.white, "user id")?;
    fits(h.black, "user id")?;
    fits(h.source_id, "source id")?;
    fits(h.start_ms, "start_ms")
}

/// The ranges of a journal record. Its encoding is checked by the caller.
pub(crate) fn record(rec: &JournalRec) -> Result<(), QuarantineReason> {
    fits(rec.game_id(), "game id")?;
    match rec {
        JournalRec::Create(c) => header(c),
        JournalRec::Snapshot(s) => header(&s.header),
        JournalRec::Move(_) | JournalRec::End(_) => Ok(()),
    }
}

/// An ended game's ranges and its encoded archive blob.
pub(crate) fn ended(game: &EndedGame) -> Result<Vec<u8>, QuarantineReason> {
    header(&game.header)?;
    fits(game.end_ms, "end_ms")?;
    let archive = encode_archive(&game.moves, &game.clk_cs)?;
    if archive.len() > MAX_ARCHIVE_BYTES {
        return Err(CodecError::TooLarge.into());
    }
    Ok(archive)
}
