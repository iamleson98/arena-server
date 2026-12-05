//! Time-free, I/O-free game state machine for standard chess.
//!
//! A [`Game`] owns the position, the packed move journal, the repetition history, the offer
//! state and the event sequence `v`. Everything that happens to a game is a [`Cmd`] passed to
//! [`Game::apply`], which returns the [`Event`]s the shard has to broadcast and journal. Clocks,
//! timers and rate limits live elsewhere: a flag, an abandon or a missing first move arrive here
//! as commands decided by the caller.
//!
//! # Packed move layout
//!
//! A move is a `u16` (15 bits used, the top bit is always zero):
//!
//! ```text
//! bit  0..=5   from square, a1 = 0, b1 = 1, ... h8 = 63
//! bit  6..=11  to square
//! bit 12..=14  promotion: 0 none, 1 knight, 2 bishop, 3 rook, 4 queen
//! ```
//!
//! Castling is stored as the king moving two files (`e1g1`, `e1c1`, `e8g8`, `e8c8`), exactly the
//! standard UCI spelling. That is unambiguous in standard chess (a king never moves two files
//! otherwise) and the packed form formats to UCI without a position. `0` (a1a1) is never valid.
//! [`pack_move`] always emits the canonical form; [`unpack_move`] also accepts the
//! "king takes own rook" spelling because shakmaty does, and the game stores the canonical form.
//!
//! # Rules implemented
//!
//! * Automatic ends, checked after every move in this order: checkmate, stalemate, insufficient
//!   material (neither side can mate), fivefold repetition, 75-move rule (150 half-moves without
//!   pawn move or capture). Checkmate on the 150th half-move therefore still wins.
//! * Claimable draws ([`Game::claimable`]): the current position has occurred three times, or 100
//!   half-moves have passed. [`Cmd::ClaimDraw`] is valid for **either** player whenever a draw
//!   is claimable in the current position (the claim concerns the position on the board; a move
//!   in flight simply makes the claim fail if the position changed first).
//! * Repetition counts positions by Zobrist hash with legal-only en-passant, which includes side
//!   to move and castling rights. The history is cut at each irreversible move.
//! * A flag against a side whose opponent cannot mate ([`Game::can_mate`]) is a draw.
//! * Draw offers: only while `ply >= 2` (before that, abort is the tool). One pending offer at
//!   a time. Offering while the opponent's offer is pending is an acceptance (crossing offers).
//!   The offer is cleared by a move of the player who did not make it; the offerer's own move
//!   keeps it. A decline (or that implicit decline by a move) clears it, and the offerer may not
//!   offer again for [`OFFER_COOLDOWN_PLIES`] plies after the offer was made
//!   ([`GameError::OfferCooldown`], as lila). Any end of the game clears it silently (the
//!   `Ended` event says it all).
//! * Abort (and the server's no-start) only while `ply < 2`, result `*`. Resign, abandon and
//!   timeout are refused while `ply < 2` ([`GameError::TooEarly`]): the caller uses abort or
//!   no-start there.
//! * At most [`MAX_PLIES`] plies: the 75-move rule and fivefold repetition end every legal game
//!   well before it (the longest possible game under them is reported at about 17,700 plies;
//!   a crude bound from 126 irreversible moves and 149 reversible plies between them is
//!   19,049, so the limit is also enforced: the game is drawn as `Fifty` at the cap, which no
//!   legal game reaches).
//!
//! `v` increments once per returned [`Event`]. A replay with [`Game::from_moves`] counts only
//! move and end events; the journal does not carry offers, so `v` after recovery differs from
//! the value before the restart. Not made equal on purpose: after recovery the server answers
//! every reconnect with `full` and clients adopt the server's `v`.

use std::fmt::Write as _;

pub use shakmaty::Color;
use shakmaty::fen::Fen;
use shakmaty::san::SanPlus;
use shakmaty::uci::UciMove;
use shakmaty::zobrist::Zobrist64;
use shakmaty::{CastlingMode, Chess, EnPassantMode, Move, Position, Role, Square};

/// Result of a game in PGN notation.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum GameResult {
    /// `1-0`
    WhiteWins,
    /// `0-1`
    BlackWins,
    /// `1/2-1/2`
    Draw,
    /// `*` (running, aborted or unknown)
    Unfinished,
}

impl GameResult {
    /// PGN result token.
    pub const fn as_str(self) -> &'static str {
        match self {
            GameResult::WhiteWins => "1-0",
            GameResult::BlackWins => "0-1",
            GameResult::Draw => "1/2-1/2",
            GameResult::Unfinished => "*",
        }
    }

    /// The result in which `color` wins.
    pub const fn win_for(color: Color) -> GameResult {
        match color {
            Color::White => GameResult::WhiteWins,
            Color::Black => GameResult::BlackWins,
        }
    }
}

/// Why a game ended.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Reason {
    Mate,
    Resign,
    Stalemate,
    /// Draw by agreement.
    Agreement,
    /// Threefold (claimed) or fivefold (automatic) repetition.
    Repetition,
    /// 50-move (claimed) or 75-move (automatic) rule.
    Fifty,
    /// Insufficient material, including a flag against a side that cannot be mated.
    Insufficient,
    /// A player left and the opponent was awarded the win.
    Timeout,
    /// A player's clock ran out.
    OutOfTime,
    Aborted,
    /// The first moves were not played in time (server decision).
    NoStart,
    /// A player abandoned the game.
    Abandon,
    /// A variant-specific end. Never produced for standard chess; kept for the wire vocabulary.
    VariantEnd,
}

impl Reason {
    /// Stable name for logs and the archive.
    pub const fn as_str(self) -> &'static str {
        match self {
            Reason::Mate => "mate",
            Reason::Resign => "resign",
            Reason::Stalemate => "stalemate",
            Reason::Agreement => "draw",
            Reason::Repetition => "repetition",
            Reason::Fifty => "fifty",
            Reason::Insufficient => "insufficient",
            Reason::Timeout => "timeout",
            Reason::OutOfTime => "outoftime",
            Reason::Aborted => "aborted",
            Reason::NoStart => "noStart",
            Reason::Abandon => "abandon",
            Reason::VariantEnd => "variantEnd",
        }
    }
}

/// Lifecycle status of a game.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Status {
    Started,
    Ended(Reason),
}

/// A move that cannot be packed, unpacked or parsed.
#[derive(Clone, Copy, Debug, PartialEq, Eq, thiserror::Error)]
pub enum MoveError {
    /// The 16 bits do not describe a from/to/promotion triple.
    #[error("malformed packed move")]
    Malformed,
    /// The UCI text does not parse.
    #[error("malformed UCI move")]
    BadUci,
    /// Well formed but not legal in the position.
    #[error("illegal move")]
    Illegal,
}

/// Plies after which a game is drawn unconditionally; see the module docs. It is also the cap
/// the codec uses for move lists.
pub const MAX_PLIES: usize = 18_000;
/// Plies a player must wait after making a draw offer that was declined or ignored.
pub const OFFER_COOLDOWN_PLIES: u32 = 20;

/// A command refused by [`Game::apply`]. The game is unchanged.
#[derive(Clone, Copy, Debug, PartialEq, Eq, thiserror::Error)]
pub enum GameError {
    #[error("game is over")]
    GameOver,
    #[error("not your turn")]
    NotYourTurn,
    #[error(transparent)]
    Move(#[from] MoveError),
    #[error("draw offers are not allowed before ply 2")]
    OfferTooEarly,
    #[error("a draw offer of yours is already pending")]
    OfferPending,
    #[error("no draw offer from the opponent")]
    NoOffer,
    #[error("the game can only be aborted before ply 2")]
    NotAbortable,
    #[error("no draw is claimable")]
    NotClaimable,
    #[error("resign, abandon and timeout need at least 2 plies; abort the game instead")]
    TooEarly,
    #[error("a draw offer of yours was declined recently")]
    OfferCooldown,
}

/// A journal that does not replay.
#[derive(Clone, Copy, Debug, PartialEq, Eq, thiserror::Error)]
#[error("journal broke at index {index}: {source}")]
pub struct ReplayError {
    /// Zero-based index of the offending move.
    pub index: usize,
    pub source: GameError,
}

/// A failure to build a game from a FEN plus a journal.
#[derive(Clone, Copy, Debug, PartialEq, Eq, thiserror::Error)]
pub enum FenOrReplayError {
    #[error("invalid FEN")]
    Fen,
    #[error(transparent)]
    Replay(#[from] ReplayError),
}

/// A FEN that is not a valid standard-chess position.
#[derive(Clone, Copy, Debug, PartialEq, Eq, thiserror::Error)]
#[error("invalid FEN")]
pub struct FenError;

/// An action on a game. `by` is the acting player; the shard maps socket to colour.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Cmd {
    /// Play a packed move (see the module docs); parse UCI with [`parse_uci`].
    Move {
        by: Color,
        packed: u16,
    },
    Resign(Color),
    DrawOffer(Color),
    DrawAccept(Color),
    DrawDecline(Color),
    ClaimDraw(Color),
    /// Either player aborts the game before ply 2.
    Abort(Color),
    /// `loser`'s clock expired (decided by the caller). Draw if the opponent cannot mate.
    Flag {
        loser: Color,
    },
    /// `loser` abandoned the game.
    Abandon {
        loser: Color,
    },
    /// `loser` left and the win is awarded to the opponent.
    Timeout {
        loser: Color,
    },
    /// The server found the game not started in time; only before ply 2.
    NoStart,
}

/// A fact the shard journals and broadcasts. One event, one increment of `v`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Event {
    /// `ply` is the number of half-moves played including this one (first move = 1).
    MoveMade {
        ply: u32,
        packed: u16,
        san: String,
    },
    /// The pending draw offer changed: `Some(offerer)` or `None` (declined or cleared).
    OfferChanged {
        offer: Option<Color>,
    },
    Ended {
        status: Status,
        result: GameResult,
    },
}

fn role_code(role: Option<Role>) -> Option<u16> {
    Some(match role {
        None => 0,
        Some(Role::Knight) => 1,
        Some(Role::Bishop) => 2,
        Some(Role::Rook) => 3,
        Some(Role::Queen) => 4,
        Some(_) => return None,
    })
}

fn code_role(code: u16) -> Result<Option<Role>, MoveError> {
    Ok(match code {
        0 => None,
        1 => Some(Role::Knight),
        2 => Some(Role::Bishop),
        3 => Some(Role::Rook),
        4 => Some(Role::Queen),
        _ => return Err(MoveError::Malformed),
    })
}

fn square_from_bits(bits: u16) -> Square {
    Square::new(u32::from(bits & 0x3f))
}

fn square_bits(sq: Square) -> u16 {
    u16::from(u8::try_from(u32::from(sq)).unwrap_or(0) & 0x3f)
}

/// Packs a standard-chess move. Castling is the king's two-file step (see the module docs).
/// Returns `0` (never a valid move) for a drop or null move, which standard chess cannot
/// produce.
pub fn pack_move(m: &Move) -> u16 {
    match m.to_uci(CastlingMode::Standard) {
        UciMove::Normal {
            from,
            to,
            promotion,
        } => match role_code(promotion) {
            Some(promo) => square_bits(from) | (square_bits(to) << 6) | (promo << 12),
            None => 0,
        },
        UciMove::Put { .. } | UciMove::Null => 0,
    }
}

fn packed_to_uci(packed: u16) -> Result<UciMove, MoveError> {
    if packed & 0x8000 != 0 {
        return Err(MoveError::Malformed);
    }
    let from = square_from_bits(packed);
    let to = square_from_bits(packed >> 6);
    let promotion = code_role((packed >> 12) & 0x7)?;
    if from == to {
        return Err(MoveError::Malformed);
    }
    Ok(UciMove::Normal {
        from,
        to,
        promotion,
    })
}

/// Unpacks `packed` and verifies it is legal in `pos`.
pub fn unpack_move(pos: &Chess, packed: u16) -> Result<Move, MoveError> {
    packed_to_uci(packed)?
        .to_move(pos)
        .map_err(|_| MoveError::Illegal)
}

/// Formats a packed move as UCI (`e2e4`, `e7e8q`, castling as `e1g1`).
pub fn format_uci(packed: u16) -> Result<String, MoveError> {
    Ok(packed_to_uci(packed)?.to_string())
}

/// Parses UCI text and checks legality in `pos`; returns the canonical packed move.
pub fn parse_uci(pos: &Chess, uci: &str) -> Result<u16, MoveError> {
    let parsed: UciMove = uci.parse().map_err(|_| MoveError::BadUci)?;
    let m = parsed.to_move(pos).map_err(|_| MoveError::Illegal)?;
    Ok(pack_move(&m))
}

fn color_index(color: Color) -> usize {
    match color {
        Color::White => 0,
        Color::Black => 1,
    }
}

fn zobrist(pos: &Chess) -> u64 {
    let Zobrist64(h) = pos.zobrist_hash(EnPassantMode::Legal);
    h
}

fn fmt_clk(cs: u32) -> String {
    let (secs, frac) = (cs / 100, cs % 100);
    let (h, m, s) = (secs / 3600, secs / 60 % 60, secs % 60);
    if frac == 0 {
        format!("{h}:{m:02}:{s:02}")
    } else {
        format!("{h}:{m:02}:{s:02}.{frac:02}")
    }
}

/// PGN tag names are `[A-Za-z0-9_]+`: other characters are dropped; an empty result drops the
/// tag.
fn pgn_header_name(name: &str) -> String {
    name.chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '_')
        .collect()
}

fn pgn_header_value(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for c in value.chars() {
        match c {
            '"' | '\\' => {
                out.push('\\');
                out.push(c);
            }
            c if c.is_control() => out.push(' '),
            _ => out.push(c),
        }
    }
    out
}

/// One live game. See the module docs for the rules.
#[derive(Clone, Debug)]
pub struct Game {
    pos: Chess,
    /// `None` for the standard start position, saving a board per game.
    start: Option<Box<Chess>>,
    moves: Vec<u16>,
    /// Zobrist hashes since the last irreversible move; the last entry is the current position.
    hashes: Vec<u64>,
    status: Status,
    result: GameResult,
    draw_offer: Option<Color>,
    /// Ply at which the pending offer was made.
    offer_ply: u32,
    /// Per colour (White, Black): the ply before which that colour may not offer again.
    offer_block: [u32; 2],
    v: u32,
}

impl Default for Game {
    fn default() -> Self {
        Game::new()
    }
}

impl Game {
    /// A fresh game from the standard start position.
    pub fn new() -> Game {
        Game::build(Chess::default(), false)
    }

    /// A game from an arbitrary standard-chess FEN (tests, adjourned setups).
    pub fn from_fen(fen: &str) -> Result<Game, FenError> {
        let fen: Fen = fen.parse().map_err(|_| FenError)?;
        let pos: Chess = fen
            .into_position(CastlingMode::Standard)
            .map_err(|_| FenError)?;
        Ok(Game::build(pos, true))
    }

    fn build(pos: Chess, keep_start: bool) -> Game {
        let mut game = Game {
            hashes: vec![zobrist(&pos)],
            start: keep_start.then(|| Box::new(pos.clone())),
            pos,
            moves: Vec::new(),
            status: Status::Started,
            result: GameResult::Unfinished,
            draw_offer: None,
            offer_ply: 0,
            offer_block: [0; 2],
            v: 0,
        };
        if let Some((reason, result)) = game.automatic_end() {
            game.status = Status::Ended(reason);
            game.result = result;
        }
        game
    }

    /// Rebuilds a game from a journal of packed moves, replaying full legality and the
    /// automatic terminations. A move after the game ended is an error.
    pub fn from_moves(moves: &[u16]) -> Result<Game, ReplayError> {
        Game::replay(Game::new(), moves)
    }

    /// Like [`Game::from_moves`] from a FEN start position.
    pub fn from_fen_moves(fen: &str, moves: &[u16]) -> Result<Game, FenOrReplayError> {
        let game = Game::from_fen(fen).map_err(|_| FenOrReplayError::Fen)?;
        Ok(Game::replay(game, moves)?)
    }

    fn replay(mut game: Game, moves: &[u16]) -> Result<Game, ReplayError> {
        game.moves.reserve(moves.len());
        for (index, &packed) in moves.iter().enumerate() {
            let by = game.pos.turn();
            game.apply(Cmd::Move { by, packed })
                .map_err(|source| ReplayError { index, source })?;
        }
        Ok(game)
    }

    /// The packed move journal, in play order.
    pub fn moves(&self) -> &[u16] {
        &self.moves
    }

    /// Half-moves played so far.
    pub fn ply(&self) -> u32 {
        u32::try_from(self.moves.len()).unwrap_or(u32::MAX)
    }

    pub fn position(&self) -> &Chess {
        &self.pos
    }

    pub fn turn(&self) -> Color {
        self.pos.turn()
    }

    pub fn status(&self) -> Status {
        self.status
    }

    pub fn result(&self) -> GameResult {
        self.result
    }

    pub fn is_over(&self) -> bool {
        matches!(self.status, Status::Ended(_))
    }

    /// The colour that made the pending draw offer, if any.
    pub fn draw_offer(&self) -> Option<Color> {
        self.draw_offer
    }

    /// Event sequence number: the count of events produced so far. After a restart the replay
    /// of the journal yields a different value (offers are not journaled), so after recovery
    /// the server answers every reconnect with `full` and clients adopt the server's `v`.
    pub fn v(&self) -> u32 {
        self.v
    }

    /// Current position as FEN (en passant square only when a legal capture exists).
    pub fn fen(&self) -> String {
        Fen::from_position(&self.pos, EnPassantMode::Legal).to_string()
    }

    /// Whether `color` still has mating material in some legal sequence of play. A flag against
    /// the side whose opponent has `can_mate == false` is a draw.
    pub fn can_mate(&self, color: Color) -> bool {
        !self.pos.has_insufficient_material(color)
    }

    /// All legal moves of the current position, packed.
    pub fn legal_moves(&self) -> Vec<u16> {
        self.pos.legal_moves().iter().map(pack_move).collect()
    }

    /// The draw either player could claim right now, if any. Repetition is reported before
    /// the fifty-move rule when both apply.
    pub fn claimable(&self) -> Option<Reason> {
        if self.is_over() {
            return None;
        }
        if self.repetitions() >= 3 {
            Some(Reason::Repetition)
        } else if self.pos.halfmoves() >= 100 {
            Some(Reason::Fifty)
        } else {
            None
        }
    }

    fn repetitions(&self) -> usize {
        let current = self.hashes.last().copied().unwrap_or_default();
        self.hashes.iter().filter(|&&h| h == current).count()
    }

    fn automatic_end(&self) -> Option<(Reason, GameResult)> {
        if self.pos.legal_moves().is_empty() {
            return Some(if self.pos.is_check() {
                (Reason::Mate, GameResult::win_for(!self.pos.turn()))
            } else {
                (Reason::Stalemate, GameResult::Draw)
            });
        }
        if self.pos.is_insufficient_material() {
            return Some((Reason::Insufficient, GameResult::Draw));
        }
        if self.moves.len() >= MAX_PLIES {
            return Some((Reason::Fifty, GameResult::Draw));
        }
        if self.repetitions() >= 5 {
            return Some((Reason::Repetition, GameResult::Draw));
        }
        if self.pos.halfmoves() >= 150 {
            return Some((Reason::Fifty, GameResult::Draw));
        }
        None
    }

    /// Clears the pending offer without agreement and starts the offerer's cooldown.
    fn clear_offer(&mut self) {
        if let Some(offerer) = self.draw_offer.take() {
            self.offer_block[color_index(offerer)] =
                self.offer_ply.saturating_add(OFFER_COOLDOWN_PLIES);
        }
    }

    fn require_started(&self) -> Result<(), GameError> {
        if self.ply() < 2 {
            Err(GameError::TooEarly)
        } else {
            Ok(())
        }
    }

    fn end(&mut self, reason: Reason, result: GameResult, events: &mut Vec<Event>) {
        self.status = Status::Ended(reason);
        self.result = result;
        self.draw_offer = None;
        events.push(Event::Ended {
            status: self.status,
            result,
        });
    }

    /// Applies a command. On error the game is unchanged. On success `v` has grown by the
    /// number of returned events.
    pub fn apply(&mut self, cmd: Cmd) -> Result<Vec<Event>, GameError> {
        if self.is_over() {
            return Err(GameError::GameOver);
        }
        let mut events = Vec::with_capacity(2);
        match cmd {
            Cmd::Move { by, packed } => self.play(by, packed, &mut events)?,
            Cmd::Resign(by) => {
                self.require_started()?;
                self.end(Reason::Resign, GameResult::win_for(!by), &mut events);
            }
            Cmd::DrawOffer(by) => {
                if self.ply() < 2 {
                    return Err(GameError::OfferTooEarly);
                }
                match self.draw_offer {
                    Some(offerer) if offerer == by => return Err(GameError::OfferPending),
                    Some(_) => self.end(Reason::Agreement, GameResult::Draw, &mut events),
                    None => {
                        if self.ply() < self.offer_block[color_index(by)] {
                            return Err(GameError::OfferCooldown);
                        }
                        self.draw_offer = Some(by);
                        self.offer_ply = self.ply();
                        events.push(Event::OfferChanged { offer: Some(by) });
                    }
                }
            }
            Cmd::DrawAccept(by) => {
                if self.draw_offer != Some(!by) {
                    return Err(GameError::NoOffer);
                }
                self.end(Reason::Agreement, GameResult::Draw, &mut events);
            }
            Cmd::DrawDecline(by) => {
                if self.draw_offer != Some(!by) {
                    return Err(GameError::NoOffer);
                }
                self.clear_offer();
                events.push(Event::OfferChanged { offer: None });
            }
            Cmd::ClaimDraw(_) => {
                let reason = self.claimable().ok_or(GameError::NotClaimable)?;
                self.end(reason, GameResult::Draw, &mut events);
            }
            Cmd::Abort(_) => {
                if self.ply() >= 2 {
                    return Err(GameError::NotAbortable);
                }
                self.end(Reason::Aborted, GameResult::Unfinished, &mut events);
            }
            Cmd::NoStart => {
                if self.ply() >= 2 {
                    return Err(GameError::NotAbortable);
                }
                self.end(Reason::NoStart, GameResult::Unfinished, &mut events);
            }
            Cmd::Flag { loser } => {
                if self.can_mate(!loser) {
                    self.end(Reason::OutOfTime, GameResult::win_for(!loser), &mut events);
                } else {
                    self.end(Reason::Insufficient, GameResult::Draw, &mut events);
                }
            }
            Cmd::Abandon { loser } => {
                self.require_started()?;
                self.end(Reason::Abandon, GameResult::win_for(!loser), &mut events);
            }
            Cmd::Timeout { loser } => {
                self.require_started()?;
                self.end(Reason::Timeout, GameResult::win_for(!loser), &mut events);
            }
        }
        self.v = self
            .v
            .saturating_add(u32::try_from(events.len()).unwrap_or(u32::MAX));
        Ok(events)
    }

    fn play(&mut self, by: Color, packed: u16, events: &mut Vec<Event>) -> Result<(), GameError> {
        if by != self.pos.turn() {
            return Err(GameError::NotYourTurn);
        }
        let m = unpack_move(&self.pos, packed)?;
        let canonical = pack_move(&m);
        let irreversible = self.pos.is_irreversible(m);
        let san = SanPlus::from_move_and_play_unchecked(&mut self.pos, m).to_string();
        self.moves.push(canonical);
        if irreversible {
            self.hashes.clear();
        }
        self.hashes.push(zobrist(&self.pos));
        events.push(Event::MoveMade {
            ply: self.ply(),
            packed: canonical,
            san,
        });
        if self.draw_offer.is_some_and(|offerer| offerer != by) {
            self.clear_offer();
            events.push(Event::OfferChanged { offer: None });
        }
        if let Some((reason, result)) = self.automatic_end() {
            self.end(reason, result, events);
        }
        Ok(())
    }

    fn start_position(&self) -> Chess {
        self.start.as_deref().cloned().unwrap_or_default()
    }

    /// SAN (with check and mate suffixes) of every move played, in order.
    pub fn san_moves(&self) -> Vec<String> {
        let mut pos = self.start_position();
        let mut out = Vec::with_capacity(self.moves.len());
        for &packed in &self.moves {
            let Ok(m) = unpack_move(&pos, packed) else {
                break;
            };
            out.push(SanPlus::from_move_and_play_unchecked(&mut pos, m).to_string());
        }
        out
    }

    /// PGN of the game. `headers` are written in the given order after dropping any `Result`,
    /// `SetUp` and `FEN` entries, which are derived here (`Result` always, `SetUp`/`FEN` for a
    /// non-standard start). `clk_cs`, when given, holds the clock reading in centiseconds after
    /// each ply (index 0 is after ply 1) and becomes `{ [%clk H:MM:SS(.cc)] }` comments; plies
    /// beyond its length get no comment.
    pub fn pgn(&self, headers: &[(&str, &str)], clk_cs: Option<&[u32]>) -> String {
        let mut out = String::with_capacity(256 + self.moves.len() * 24);
        let mut tag = |name: &str, value: &str| {
            let name = pgn_header_name(name);
            if !name.is_empty() {
                let _ = writeln!(out, "[{name} \"{}\"]", pgn_header_value(value));
            }
        };
        for (name, value) in headers {
            if !matches!(pgn_header_name(name).as_str(), "Result" | "SetUp" | "FEN") {
                tag(name, value);
            }
        }
        tag("Result", self.result.as_str());
        if let Some(start) = &self.start {
            tag("SetUp", "1");
            tag(
                "FEN",
                &Fen::from_position(&**start, EnPassantMode::Legal).to_string(),
            );
        }
        out.push('\n');

        let start = self.start_position();
        let first_turn = start.turn();
        let mut number = start.fullmoves().get();
        let mut needs_number = true;
        for (i, san) in self.san_moves().iter().enumerate() {
            let white = (i % 2 == 0) == (first_turn == Color::White);
            if white {
                let _ = write!(out, "{number}. ");
            } else if needs_number {
                let _ = write!(out, "{number}... ");
            }
            out.push_str(san);
            out.push(' ');
            needs_number = false;
            if let Some(&cs) = clk_cs.and_then(|c| c.get(i)) {
                let _ = write!(out, "{{ [%clk {}] }} ", fmt_clk(cs));
                needs_number = true;
            }
            if !white {
                number += 1;
            }
        }
        out.push_str(self.result.as_str());
        out.push('\n');
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn game_is_drawn_at_the_ply_cap() {
        let mut g = Game::new();
        // pad the journal as if MAX_PLIES - 1 plies had been played (positions are not
        // consulted by the cap)
        g.moves = vec![pack_move_str("g1f3"); MAX_PLIES - 1];
        assert_eq!(g.status(), Status::Started);
        let packed = parse_uci(g.position(), "e2e4").unwrap();
        let events = g
            .apply(Cmd::Move {
                by: Color::White,
                packed,
            })
            .unwrap();
        assert_eq!(g.ply() as usize, MAX_PLIES);
        assert_eq!(g.status(), Status::Ended(Reason::Fifty));
        assert_eq!(g.result(), GameResult::Draw);
        assert!(matches!(events.last(), Some(Event::Ended { .. })));
    }

    fn pack_move_str(uci: &str) -> u16 {
        parse_uci(&Chess::default(), uci).unwrap()
    }
}
