//! Compact binary encodings: journal records and the archive blob.
//!
//! Integers are LEB128 varints written by hand (canonical form only: a varint with redundant
//! zero continuation bytes is refused); a move is a fixed little-endian `u16`. Every decoder is
//! total: any byte string yields a record or a [`CodecError`], never a panic, and allocations
//! are sized only after checking them against the remaining input and the explicit caps
//! ([`MAX_PLIES`], [`MAX_ARCHIVE_BYTES`]). Enums travel as one byte with an explicit mapping;
//! unknown bytes are errors.
//!
//! # Snapshots and recovery
//!
//! A [`SnapshotRec`] is one atomic record that carries the whole [`CreateRec`] header plus the
//! moves, the clock after each move and both sides' stored clocks, so a game can be rebuilt after
//! the journal table holding its `Create` record has been deleted (`journal_old` rotation).
//! `white_cs` / `black_cs` are the stored values after the last move, i.e. [`Clock::remaining`],
//! **not** `remaining_at(now)`: the running side's pending time is not deducted, exactly as the
//! restart rule wants. Nothing else is persisted: pending draw offers, the lag trackers (quota
//! and estimate) and the monotonic start of the running side are not restorable, they restart
//! fresh (an offer is simply gone after a restart, clients resync with `full`).
//!
//! Recovery recipe: take the newest snapshot of the game, then the `Move` records after it,
//! and call [`recover`]. The result is the `Game`, the paused `Clock` (call [`Clock::resume`] when
//! the shard takes over) and the clock log. A game whose last record is an `End` is not recovered
//! at all; the caller applies the `End` record to the archive path instead. Only standard
//! starting positions are supported.

use crate::clock::{Clock, ClockConfig};
use crate::game::{Color, Game, ReplayError};
use thiserror::Error;

/// Format version of journal records and archive blobs.
pub const VERSION: u8 = 1;
/// Most plies in one game, the one cap shared with [`Game`] (see [`crate::game::MAX_PLIES`]).
pub const MAX_PLIES: usize = crate::game::MAX_PLIES;
/// Largest archive blob accepted on decode. A maximal game needs at most `4 + 7 * MAX_PLIES`
/// bytes (2 for the move, up to 5 for the zigzag clock delta), about 123 KiB.
pub const MAX_ARCHIVE_BYTES: usize = 128 * 1024;

const TAG_CREATE: u8 = 1;
const TAG_MOVE: u8 = 2;
const TAG_SNAPSHOT: u8 = 3;
const TAG_END: u8 = 4;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Error)]
pub enum CodecError {
    #[error("input ends early")]
    Truncated,
    #[error("unsupported version {0}")]
    BadVersion(u8),
    #[error("unknown record tag {0}")]
    BadTag(u8),
    #[error("malformed varint")]
    BadVarint,
    #[error("value out of range for {0}")]
    OutOfRange(&'static str),
    #[error("invalid {0} byte")]
    BadEnum(&'static str),
    #[error("more than the allowed plies or bytes")]
    TooLarge,
    #[error("moves and clocks differ in length")]
    LengthMismatch,
    #[error("bytes left over after the record")]
    TrailingBytes,
}

/// Game status as stored. Byte values are the explicit mapping.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Status {
    Created = 0,
    Started = 1,
    Aborted = 2,
    Mate = 3,
    Resign = 4,
    Stalemate = 5,
    Timeout = 6,
    DrawAgreed = 7,
    Repetition = 8,
    Abandoned = 9,
    NoStart = 10,
    Fifty = 11,
    Insufficient = 12,
    OutOfTime = 13,
    VariantEnd = 14,
}

impl Status {
    fn from_byte(b: u8) -> Result<Self, CodecError> {
        Ok(match b {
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
            _ => return Err(CodecError::BadEnum("status")),
        })
    }
}

impl From<crate::game::Status> for Status {
    /// Lossless: every game status and end reason has its own stored value.
    fn from(status: crate::game::Status) -> Self {
        use crate::game::{Reason, Status as G};
        match status {
            G::Started => Status::Started,
            G::Ended(reason) => match reason {
                Reason::Mate => Status::Mate,
                Reason::Resign => Status::Resign,
                Reason::Stalemate => Status::Stalemate,
                Reason::Agreement => Status::DrawAgreed,
                Reason::Repetition => Status::Repetition,
                Reason::Fifty => Status::Fifty,
                Reason::Insufficient => Status::Insufficient,
                Reason::Timeout => Status::Timeout,
                Reason::OutOfTime => Status::OutOfTime,
                Reason::Aborted => Status::Aborted,
                Reason::NoStart => Status::NoStart,
                Reason::Abandon => Status::Abandoned,
                Reason::VariantEnd => Status::VariantEnd,
            },
        }
    }
}

impl From<crate::game::GameResult> for Outcome {
    fn from(result: crate::game::GameResult) -> Self {
        use crate::game::GameResult;
        match result {
            GameResult::WhiteWins => Outcome::White,
            GameResult::BlackWins => Outcome::Black,
            GameResult::Draw => Outcome::Draw,
            GameResult::Unfinished => Outcome::None,
        }
    }
}

/// Game result. Byte values are the explicit mapping.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Outcome {
    None = 0,
    White = 1,
    Black = 2,
    Draw = 3,
}

impl Outcome {
    fn from_byte(b: u8) -> Result<Self, CodecError> {
        Ok(match b {
            0 => Outcome::None,
            1 => Outcome::White,
            2 => Outcome::Black,
            3 => Outcome::Draw,
            _ => return Err(CodecError::BadEnum("outcome")),
        })
    }
}

/// [`CreateRec::flags`] bit: the game came from a direct challenge, not the lobby pool.
pub const FLAG_CHALLENGE: u8 = 1 << 0;
/// [`CreateRec::flags`] bit: the game is a rematch of an earlier game between the same pair.
pub const FLAG_REMATCH: u8 = 1 << 1;

/// Header written when a game is created.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CreateRec {
    pub game_id: u64,
    pub white: u64,
    pub black: u64,
    pub initial_cs: u32,
    pub increment_cs: u32,
    pub rated: bool,
    /// Perf (rating category) code assigned by the caller.
    pub perf: u8,
    pub start_ms: u64,
    /// Origin bits: [`FLAG_CHALLENGE`], [`FLAG_REMATCH`]; the other bits are 0. Games created
    /// before the bits existed read 0 (from the lobby pool). The codec stores the byte as is.
    pub flags: u8,
    /// Seek or challenge this game came from (0 if none).
    pub source_id: u64,
}

/// One move with its clock.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MoveRec {
    pub game_id: u64,
    pub ply: u32,
    pub packed_move: u16,
    pub clk_after_cs: u32,
    pub recv_ms: u64,
}

/// Full state of a live game; replaces everything earlier for the game on recovery.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SnapshotRec {
    /// The `Create` record's content, repeated so the snapshot stands alone.
    pub header: CreateRec,
    pub moves: Vec<u16>,
    /// Clock after each move, same length as `moves`.
    pub clk_cs: Vec<u32>,
    /// White's stored remaining time after the last move ([`Clock::remaining`]).
    pub white_cs: u32,
    /// Black's stored remaining time after the last move.
    pub black_cs: u32,
    pub status: Status,
}

impl SnapshotRec {
    pub fn game_id(&self) -> u64 {
        self.header.game_id
    }

    /// Captures a live game: moves and status from `game`, stored clocks from `clock`
    /// ([`Clock::remaining`]), the per-move clock log from the caller.
    pub fn capture(
        header: &CreateRec,
        game: &Game,
        clk_cs: &[u32],
        clock: &Clock,
    ) -> Result<Self, CodecError> {
        if clk_cs.len() != game.moves().len() {
            return Err(CodecError::LengthMismatch);
        }
        let stored = |color| u32::try_from(clock.remaining(color)).unwrap_or(0);
        Ok(Self {
            header: header.clone(),
            moves: game.moves().to_vec(),
            clk_cs: clk_cs.to_vec(),
            white_cs: stored(Color::White),
            black_cs: stored(Color::Black),
            status: game.status().into(),
        })
    }
}

/// A game rebuilt from a snapshot and the journal tail.
#[derive(Debug, Clone)]
pub struct Recovered {
    pub header: CreateRec,
    pub game: Game,
    /// Paused (or not started, before ply 2); call [`Clock::resume`] when play continues.
    pub clock: Clock,
    /// Clock after each move, snapshot plus tail.
    pub clk_cs: Vec<u32>,
}

/// Why a snapshot and its tail do not make a game.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Error)]
pub enum RecoverError {
    #[error("snapshot moves and clocks differ in length")]
    LengthMismatch,
    #[error("a tail record belongs to another game")]
    WrongGame,
    #[error("tail move for ply {got}, expected {expected}")]
    Gap { expected: u32, got: u32 },
    #[error("more than {MAX_PLIES} plies")]
    TooLong,
    #[error("the moves do not replay: {0}")]
    Replay(#[from] ReplayError),
}

fn to_i32(cs: u32) -> i32 {
    i32::try_from(cs).unwrap_or(i32::MAX)
}

/// Rebuilds the game and the clock of a live game from its newest snapshot plus the `Move`
/// records journaled after it, in order. Tail records at or below the snapshot's ply are
/// skipped (re-delivery is harmless); a gap, a record of another game or a move that does not
/// replay is an error. The clock is the stored value after the last move per side (a tail
/// move's `clk_after_cs` replaces its mover's value), with the turn from the game; the lag
/// trackers start fresh.
pub fn recover(snapshot: &SnapshotRec, tail: &[MoveRec]) -> Result<Recovered, RecoverError> {
    if snapshot.moves.len() != snapshot.clk_cs.len() {
        return Err(RecoverError::LengthMismatch);
    }
    let mut moves = snapshot.moves.clone();
    let mut clk_cs = snapshot.clk_cs.clone();
    let mut remaining = [to_i32(snapshot.white_cs), to_i32(snapshot.black_cs)];
    for rec in tail {
        if rec.game_id != snapshot.header.game_id {
            return Err(RecoverError::WrongGame);
        }
        let expected = u32::try_from(moves.len() + 1).unwrap_or(u32::MAX);
        if rec.ply < expected {
            continue;
        }
        if rec.ply != expected {
            return Err(RecoverError::Gap {
                expected,
                got: rec.ply,
            });
        }
        if moves.len() >= MAX_PLIES {
            return Err(RecoverError::TooLong);
        }
        moves.push(rec.packed_move);
        clk_cs.push(rec.clk_after_cs);
        remaining[(rec.ply as usize + 1) % 2] = to_i32(rec.clk_after_cs);
    }
    let game = Game::from_moves(&moves)?;
    let config = ClockConfig::new(snapshot.header.initial_cs, snapshot.header.increment_cs);
    let clock = Clock::restore(config, remaining, game.turn(), game.ply());
    Ok(Recovered {
        header: snapshot.header.clone(),
        game,
        clock,
        clk_cs,
    })
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EndRec {
    pub game_id: u64,
    pub status: Status,
    pub outcome: Outcome,
    pub end_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum JournalRec {
    Create(CreateRec),
    Move(MoveRec),
    Snapshot(SnapshotRec),
    End(EndRec),
}

// ---- primitives ----------------------------------------------------------------------

/// Appends `v` as a LEB128 varint.
pub fn write_varint(out: &mut Vec<u8>, mut v: u64) {
    while v >= 0x80 {
        out.push((v as u8 & 0x7f) | 0x80);
        v >>= 7;
    }
    out.push(v as u8);
}

fn zigzag(v: i64) -> u64 {
    ((v << 1) ^ (v >> 63)) as u64
}

fn unzigzag(v: u64) -> i64 {
    ((v >> 1) as i64) ^ -((v & 1) as i64)
}

struct Reader<'a> {
    buf: &'a [u8],
}

impl<'a> Reader<'a> {
    fn byte(&mut self) -> Result<u8, CodecError> {
        let (&b, rest) = self.buf.split_first().ok_or(CodecError::Truncated)?;
        self.buf = rest;
        Ok(b)
    }

    fn take(&mut self, n: usize) -> Result<&'a [u8], CodecError> {
        if self.buf.len() < n {
            return Err(CodecError::Truncated);
        }
        let (head, rest) = self.buf.split_at(n);
        self.buf = rest;
        Ok(head)
    }

    fn varint(&mut self) -> Result<u64, CodecError> {
        let mut v: u64 = 0;
        for i in 0..10 {
            let b = self.byte()?;
            if i == 9 && b > 1 {
                return Err(CodecError::BadVarint);
            }
            v |= u64::from(b & 0x7f) << (7 * i);
            if b & 0x80 == 0 {
                // a trailing zero group is a non-canonical (padded) encoding
                if b == 0 && i > 0 {
                    return Err(CodecError::BadVarint);
                }
                return Ok(v);
            }
        }
        Err(CodecError::BadVarint)
    }

    fn u32(&mut self, field: &'static str) -> Result<u32, CodecError> {
        u32::try_from(self.varint()?).map_err(|_| CodecError::OutOfRange(field))
    }

    fn bool(&mut self) -> Result<bool, CodecError> {
        match self.byte()? {
            0 => Ok(false),
            1 => Ok(true),
            _ => Err(CodecError::BadEnum("bool")),
        }
    }

    fn finish(&self) -> Result<(), CodecError> {
        if self.buf.is_empty() {
            Ok(())
        } else {
            Err(CodecError::TrailingBytes)
        }
    }
}

// ---- moves and clocks (shared by snapshot and archive) ---------------------------------

/// `n`, `n` little-endian `u16` moves, then `n` zigzag varint clock deltas, each against the
/// same side's previous clock (the first two against 0).
fn write_moves_clocks(out: &mut Vec<u8>, moves: &[u16], clk_cs: &[u32]) -> Result<(), CodecError> {
    if moves.len() != clk_cs.len() {
        return Err(CodecError::LengthMismatch);
    }
    if moves.len() > MAX_PLIES {
        return Err(CodecError::TooLarge);
    }
    write_varint(out, moves.len() as u64);
    for m in moves {
        out.extend_from_slice(&m.to_le_bytes());
    }
    for (i, &c) in clk_cs.iter().enumerate() {
        let base = if i >= 2 { clk_cs[i - 2] } else { 0 };
        write_varint(out, zigzag(i64::from(c) - i64::from(base)));
    }
    Ok(())
}

fn read_moves_clocks(r: &mut Reader<'_>) -> Result<(Vec<u16>, Vec<u32>), CodecError> {
    let n = usize::try_from(r.varint()?).map_err(|_| CodecError::TooLarge)?;
    if n > MAX_PLIES {
        return Err(CodecError::TooLarge);
    }
    let raw = r.take(n * 2)?;
    let moves: Vec<u16> = raw
        .as_chunks::<2>()
        .0
        .iter()
        .map(|c| u16::from_le_bytes(*c))
        .collect();
    let mut clk: Vec<u32> = Vec::with_capacity(n);
    for i in 0..n {
        let base = if i >= 2 { i64::from(clk[i - 2]) } else { 0 };
        let delta = unzigzag(r.varint()?);
        let c = base
            .checked_add(delta)
            .and_then(|v| u32::try_from(v).ok())
            .ok_or(CodecError::OutOfRange("clock"))?;
        clk.push(c);
    }
    Ok((moves, clk))
}

fn write_create(out: &mut Vec<u8>, r: &CreateRec) {
    write_varint(out, r.game_id);
    write_varint(out, r.white);
    write_varint(out, r.black);
    write_varint(out, u64::from(r.initial_cs));
    write_varint(out, u64::from(r.increment_cs));
    out.push(u8::from(r.rated));
    out.push(r.perf);
    write_varint(out, r.start_ms);
    out.push(r.flags);
    write_varint(out, r.source_id);
}

fn read_create(r: &mut Reader<'_>) -> Result<CreateRec, CodecError> {
    Ok(CreateRec {
        game_id: r.varint()?,
        white: r.varint()?,
        black: r.varint()?,
        initial_cs: r.u32("initial_cs")?,
        increment_cs: r.u32("increment_cs")?,
        rated: r.bool()?,
        perf: r.byte()?,
        start_ms: r.varint()?,
        flags: r.byte()?,
        source_id: r.varint()?,
    })
}

// ---- archive ---------------------------------------------------------------------------

/// Archive blob: version, then moves and clock deltas (~400 B for a 40-move game).
/// Errors when the slices differ in length or exceed [`MAX_PLIES`].
pub fn encode_archive(moves: &[u16], clk_cs: &[u32]) -> Result<Vec<u8>, CodecError> {
    let mut out = Vec::with_capacity(1 + 2 + moves.len() * 4);
    out.push(VERSION);
    write_moves_clocks(&mut out, moves, clk_cs)?;
    Ok(out)
}

/// Inverse of [`encode_archive`]. Inputs above [`MAX_ARCHIVE_BYTES`] are refused before
/// parsing.
pub fn decode_archive(bytes: &[u8]) -> Result<(Vec<u16>, Vec<u32>), CodecError> {
    if bytes.len() > MAX_ARCHIVE_BYTES {
        return Err(CodecError::TooLarge);
    }
    let mut r = Reader { buf: bytes };
    let v = r.byte()?;
    if v != VERSION {
        return Err(CodecError::BadVersion(v));
    }
    let out = read_moves_clocks(&mut r)?;
    r.finish()?;
    Ok(out)
}

// ---- journal records -------------------------------------------------------------------

impl JournalRec {
    pub fn game_id(&self) -> u64 {
        match self {
            JournalRec::Create(r) => r.game_id,
            JournalRec::Move(r) => r.game_id,
            JournalRec::Snapshot(r) => r.game_id(),
            JournalRec::End(r) => r.game_id,
        }
    }

    /// Appends the record (version, tag, fields) to `out`. On error `out` is restored to
    /// its previous length.
    pub fn encode(&self, out: &mut Vec<u8>) -> Result<(), CodecError> {
        let start = out.len();
        let res = self.encode_inner(out);
        if res.is_err() {
            out.truncate(start);
        }
        res
    }

    fn encode_inner(&self, out: &mut Vec<u8>) -> Result<(), CodecError> {
        out.push(VERSION);
        match self {
            JournalRec::Create(r) => {
                out.push(TAG_CREATE);
                write_create(out, r);
            }
            JournalRec::Move(r) => {
                out.push(TAG_MOVE);
                write_varint(out, r.game_id);
                write_varint(out, u64::from(r.ply));
                out.extend_from_slice(&r.packed_move.to_le_bytes());
                write_varint(out, u64::from(r.clk_after_cs));
                write_varint(out, r.recv_ms);
            }
            JournalRec::Snapshot(r) => {
                out.push(TAG_SNAPSHOT);
                write_create(out, &r.header);
                write_moves_clocks(out, &r.moves, &r.clk_cs)?;
                write_varint(out, u64::from(r.white_cs));
                write_varint(out, u64::from(r.black_cs));
                out.push(r.status as u8);
            }
            JournalRec::End(r) => {
                out.push(TAG_END);
                write_varint(out, r.game_id);
                out.push(r.status as u8);
                out.push(r.outcome as u8);
                write_varint(out, r.end_ms);
            }
        }
        Ok(())
    }

    /// Decodes exactly one record from `bytes`; total on arbitrary input.
    pub fn decode(bytes: &[u8]) -> Result<Self, CodecError> {
        let mut r = Reader { buf: bytes };
        let v = r.byte()?;
        if v != VERSION {
            return Err(CodecError::BadVersion(v));
        }
        let rec = match r.byte()? {
            TAG_CREATE => JournalRec::Create(read_create(&mut r)?),
            TAG_MOVE => JournalRec::Move(MoveRec {
                game_id: r.varint()?,
                ply: r.u32("ply")?,
                packed_move: {
                    let b = r.take(2)?;
                    u16::from_le_bytes([b[0], b[1]])
                },
                clk_after_cs: r.u32("clk_after_cs")?,
                recv_ms: r.varint()?,
            }),
            TAG_SNAPSHOT => {
                let header = read_create(&mut r)?;
                let (moves, clk_cs) = read_moves_clocks(&mut r)?;
                JournalRec::Snapshot(SnapshotRec {
                    header,
                    moves,
                    clk_cs,
                    white_cs: r.u32("white_cs")?,
                    black_cs: r.u32("black_cs")?,
                    status: Status::from_byte(r.byte()?)?,
                })
            }
            TAG_END => JournalRec::End(EndRec {
                game_id: r.varint()?,
                status: Status::from_byte(r.byte()?)?,
                outcome: Outcome::from_byte(r.byte()?)?,
                end_ms: r.varint()?,
            }),
            t => return Err(CodecError::BadTag(t)),
        };
        r.finish()?;
        Ok(rec)
    }
}
