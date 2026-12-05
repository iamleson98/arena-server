//! JSON text frames of the game protocol (`docs/PROTOCOL.md`).
//!
//! Every frame is `{"t":"<type>","d":{...}}`. Server frames are written straight into a
//! reusable [`BytesMut`] (no `serde_json::Value`, no intermediate `String`): the shard encodes an
//! event once and hands the frozen [`Bytes`](bytes::Bytes) to every recipient. Client frames are
//! parsed with borrowed serde structs and validated into [`ClientFrame`]; the parser is total:
//! unknown `t` is [`ClientFrame::Ignored`], anything else wrong is a [`WireError`] that the
//! socket layer turns into close code [`CLOSE_BAD_FRAME`].
//!
//! Strings in client frames are borrowed from the input, so one that contains a JSON escape
//! sequence is rejected as malformed (ids and UCI never need escapes).

use arena_core::game::Color;
use arena_core::ids::GameId;
use arena_core::pairing::ColorPref;
use bytes::{BufMut, BytesMut};
use serde::Deserialize;
use serde_json::value::RawValue;
use thiserror::Error;

use crate::auth::MAX_USER_ID;
use crate::shard::{Action, UciBuf};

/// Largest inbound frame in bytes; larger frames are refused before parsing.
pub const MAX_FRAME_BYTES: usize = 2048;
/// Largest frame the server sends: a `full` of a maximal game (18,000 plies, five bytes a move,
/// about 90 KB) plus its envelope. The connection layer's outbound write cap must be at least
/// this.
pub const MAX_OUTBOUND_BYTES: usize = 128 * 1024;
/// WebSocket close code for a malformed or oversized frame.
pub const CLOSE_BAD_FRAME: u16 = 4400;

/// Why an inbound frame was refused; the socket closes with [`CLOSE_BAD_FRAME`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, Error)]
pub enum WireError {
    #[error("frame larger than {MAX_FRAME_BYTES} bytes")]
    TooLarge,
    #[error("malformed frame")]
    Malformed,
}

/// A validated client frame about one game, a lobby request, or the heartbeat. Messages of other
/// layers (chat) and unknown types are [`ClientFrame::Ignored`] here. The numbers of a lobby
/// request are only syntax checked: whether a time control is allowed is the lobby's decision
/// (`err bad-time-control`), not a malformed frame.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ClientFrame {
    /// `sub` with `k = "game"`: becomes `Input::Subscribe`.
    SubGame {
        game: GameId,
    },
    UnsubGame {
        game: GameId,
    },
    Move {
        game: GameId,
        uci: UciBuf,
        /// Client lag claim in centiseconds.
        lag_cs: Option<u32>,
        /// Event sequence the client last saw.
        v: Option<u32>,
    },
    Act {
        game: GameId,
        action: Action,
    },
    Resync {
        game: GameId,
        v: u32,
    },
    /// `seek`: wait in the quick-pairing pool of `(t, i, rated)`.
    Seek {
        t: u32,
        i: u32,
        rated: bool,
        col: ColorPref,
    },
    /// `seek-cancel`: leave every pool.
    SeekCancel,
    /// `challenge`: a friend link, optionally for one user only.
    Challenge {
        to: Option<u64>,
        t: u32,
        i: u32,
        rated: bool,
        col: ColorPref,
    },
    /// `challenge-accept`: the 128-bit token of a link.
    ChallengeAccept {
        token: [u8; 16],
    },
    /// `rematch-offer`: offer the opponent of a finished game the same game again (accepts when
    /// the opponent already offered).
    RematchOffer {
        game: GameId,
    },
    RematchAccept {
        game: GameId,
    },
    /// `rematch-decline`: decline the opponent's offer, or withdraw one's own.
    RematchDecline {
        game: GameId,
    },
    /// `p`: the heartbeat, answered with `n`.
    Ping,
    Ignored,
}

#[derive(Deserialize)]
struct Envelope<'a> {
    #[serde(borrow)]
    t: &'a str,
    #[serde(borrow)]
    d: Option<&'a RawValue>,
}

#[derive(Deserialize)]
struct GameD<'a> {
    g: &'a str,
}

#[derive(Deserialize)]
struct MoveD<'a> {
    g: &'a str,
    u: &'a str,
    l: Option<u32>,
    v: Option<u32>,
}

#[derive(Deserialize)]
struct ResyncD<'a> {
    g: &'a str,
    v: u32,
}

#[derive(Deserialize)]
struct TopicD<'a> {
    k: &'a str,
    id: Option<&'a str>,
}

#[derive(Deserialize)]
struct SeekD<'a> {
    t: u32,
    i: u32,
    #[serde(default)]
    rated: bool,
    col: Option<&'a str>,
}

#[derive(Deserialize)]
struct ChallengeD<'a> {
    to: Option<&'a str>,
    t: u32,
    i: u32,
    #[serde(default)]
    rated: bool,
    col: Option<&'a str>,
}

#[derive(Deserialize)]
struct TokenD<'a> {
    token: &'a str,
}

fn body<'a, T: Deserialize<'a>>(d: Option<&'a RawValue>) -> Result<T, WireError> {
    let raw = d.ok_or(WireError::Malformed)?;
    serde_json::from_str(raw.get()).map_err(|_| WireError::Malformed)
}

fn game_id(text: &str) -> Result<GameId, WireError> {
    GameId::parse(text).map_err(|_| WireError::Malformed)
}

/// `w`, `b` or `r` (random, also the default when the field is absent).
fn color_pref(text: Option<&str>) -> Result<ColorPref, WireError> {
    match text {
        None | Some("r") => Ok(ColorPref::Random),
        Some("w") => Ok(ColorPref::White),
        Some("b") => Ok(ColorPref::Black),
        Some(_) => Err(WireError::Malformed),
    }
}

/// A user id as the portal writes it: a canonical decimal string in `1..=MAX_USER_ID`.
pub fn parse_user_id(text: &str) -> Option<u64> {
    let canonical = !text.is_empty()
        && text.len() <= 16
        && !text.starts_with('0')
        && text.bytes().all(|b| b.is_ascii_digit());
    canonical
        .then(|| text.parse::<u64>().ok())
        .flatten()
        .filter(|id| (1..=MAX_USER_ID).contains(id))
}

fn hex_nibble(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        _ => None,
    }
}

/// 32 lowercase hex digits as 16 bytes.
pub fn parse_token(text: &str) -> Option<[u8; 16]> {
    let bytes = text.as_bytes();
    if bytes.len() != 32 {
        return None;
    }
    let (pairs, _) = bytes.as_chunks::<2>();
    let mut out = [0u8; 16];
    for (slot, [high, low]) in out.iter_mut().zip(pairs) {
        *slot = hex_nibble(*high)? << 4 | hex_nibble(*low)?;
    }
    Some(out)
}

fn act(d: Option<&RawValue>, action: Action) -> Result<ClientFrame, WireError> {
    let d: GameD = body(d)?;
    Ok(ClientFrame::Act {
        game: game_id(d.g)?,
        action,
    })
}

/// Parses one inbound text frame. Total: never panics.
pub fn parse_client(text: &str) -> Result<ClientFrame, WireError> {
    if text.len() > MAX_FRAME_BYTES {
        return Err(WireError::TooLarge);
    }
    let env: Envelope = serde_json::from_str(text).map_err(|_| WireError::Malformed)?;
    match env.t {
        "move" => {
            let d: MoveD = body(env.d)?;
            Ok(ClientFrame::Move {
                game: game_id(d.g)?,
                uci: UciBuf::new(d.u).ok_or(WireError::Malformed)?,
                lag_cs: d.l,
                v: d.v,
            })
        }
        "sub" | "unsub" => {
            let d: TopicD = body(env.d)?;
            if d.k != "game" {
                return Ok(ClientFrame::Ignored);
            }
            let game = game_id(d.id.ok_or(WireError::Malformed)?)?;
            Ok(if env.t == "sub" {
                ClientFrame::SubGame { game }
            } else {
                ClientFrame::UnsubGame { game }
            })
        }
        "resync" => {
            let d: ResyncD = body(env.d)?;
            Ok(ClientFrame::Resync {
                game: game_id(d.g)?,
                v: d.v,
            })
        }
        "resign" => act(env.d, Action::Resign),
        "abort" => act(env.d, Action::Abort),
        "draw-offer" => act(env.d, Action::DrawOffer),
        "draw-accept" => act(env.d, Action::DrawAccept),
        "draw-decline" => act(env.d, Action::DrawDecline),
        "claim-draw" => act(env.d, Action::ClaimDraw),
        "flag" => act(env.d, Action::Flag),
        "claim-abandon" => act(env.d, Action::ClaimAbandon),
        "seek" => {
            let d: SeekD = body(env.d)?;
            Ok(ClientFrame::Seek {
                t: d.t,
                i: d.i,
                rated: d.rated,
                col: color_pref(d.col)?,
            })
        }
        "seek-cancel" => Ok(ClientFrame::SeekCancel),
        "challenge" => {
            let d: ChallengeD = body(env.d)?;
            Ok(ClientFrame::Challenge {
                to: d
                    .to
                    .map(|to| parse_user_id(to).ok_or(WireError::Malformed))
                    .transpose()?,
                t: d.t,
                i: d.i,
                rated: d.rated,
                col: color_pref(d.col)?,
            })
        }
        "challenge-accept" => {
            let d: TokenD = body(env.d)?;
            Ok(ClientFrame::ChallengeAccept {
                token: parse_token(d.token).ok_or(WireError::Malformed)?,
            })
        }
        "rematch-offer" | "rematch-accept" | "rematch-decline" => {
            let d: GameD = body(env.d)?;
            let game = game_id(d.g)?;
            Ok(match env.t {
                "rematch-offer" => ClientFrame::RematchOffer { game },
                "rematch-accept" => ClientFrame::RematchAccept { game },
                _ => ClientFrame::RematchDecline { game },
            })
        }
        "p" => Ok(ClientFrame::Ping),
        _ => Ok(ClientFrame::Ignored),
    }
}

/// Error codes of the `err` frame (`d.c`). The message is English debugging text; clients
/// localise by code.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum ErrCode {
    /// The handle or game id is unknown, evicted or reused.
    Gone,
    /// The connection is not a player of the game.
    NotPlayer,
    Over,
    Turn,
    Illegal,
    BadMove,
    /// The client's `v` differs from the game's; a `full` follows.
    Stale,
    /// The clock is paused after a restart; it resumes when the side to move is back.
    Paused,
    TooEarly,
    OfferPending,
    NoOffer,
    NotAbortable,
    NoClaim,
    Cooldown,
    NotFlagged,
    ClaimEarly,
    OpponentPresent,
    /// The socket was marked away; resubscribe (or wait for `ConnBack`) before acting.
    Away,
    /// Another socket of the same user took over as the player; this one now only watches.
    Displaced,
    /// The server is draining or shedding load, or a lobby cap is reached.
    Busy,
    /// A cap (games or spectators) is reached.
    Capacity,
    /// The user (or the other side of a challenge) is in a live game.
    AlreadyPlaying,
    /// The time control is outside the allowed range.
    BadTimeControl,
    /// More than the allowed seeks and challenges in a minute.
    RateLimited,
    /// The challenge token is unknown, expired, used, or not for this user.
    NoSuchChallenge,
    /// The rematch slot is unknown, expired, not this user's game, or its game's end is not
    /// durable yet (or was lost in a restart).
    NoRematch,
    /// A guest watcher asked for a game it may not watch (casual games are not public).
    Private,
}

impl ErrCode {
    pub const fn as_str(self) -> &'static str {
        match self {
            ErrCode::Gone => "gone",
            ErrCode::NotPlayer => "notplayer",
            ErrCode::Over => "over",
            ErrCode::Turn => "turn",
            ErrCode::Illegal => "illegal",
            ErrCode::BadMove => "badmove",
            ErrCode::Stale => "stale",
            ErrCode::Paused => "paused",
            ErrCode::TooEarly => "tooearly",
            ErrCode::OfferPending => "offerpending",
            ErrCode::NoOffer => "nooffer",
            ErrCode::NotAbortable => "notabortable",
            ErrCode::NoClaim => "noclaim",
            ErrCode::Cooldown => "cooldown",
            ErrCode::NotFlagged => "notflagged",
            ErrCode::ClaimEarly => "claimearly",
            ErrCode::OpponentPresent => "present",
            ErrCode::Away => "away",
            ErrCode::Displaced => "displaced",
            ErrCode::Busy => "busy",
            ErrCode::Capacity => "capacity",
            ErrCode::AlreadyPlaying => "already-playing",
            ErrCode::BadTimeControl => "bad-time-control",
            ErrCode::RateLimited => "rate-limited",
            ErrCode::NoSuchChallenge => "no-such-challenge",
            ErrCode::NoRematch => "no-rematch",
            ErrCode::Private => "private",
        }
    }

    pub const fn message(self) -> &'static str {
        match self {
            ErrCode::Gone => "unknown or finished game handle",
            ErrCode::NotPlayer => "not a player of this game",
            ErrCode::Over => "game is over",
            ErrCode::Turn => "not your turn",
            ErrCode::Illegal => "illegal move",
            ErrCode::BadMove => "malformed move",
            ErrCode::Stale => "state is stale, resyncing",
            ErrCode::Paused => "clock is paused after a restart",
            ErrCode::TooEarly => "not possible before ply 2",
            ErrCode::OfferPending => "a draw offer of yours is pending",
            ErrCode::NoOffer => "no offer from the opponent",
            ErrCode::NotAbortable => "only before ply 2",
            ErrCode::NoClaim => "no draw is claimable",
            ErrCode::Cooldown => "offer cooldown",
            ErrCode::NotFlagged => "the opponent is not out of time",
            ErrCode::ClaimEarly => "the claim window has not passed",
            ErrCode::OpponentPresent => "the opponent is present",
            ErrCode::Away => "socket is marked away",
            ErrCode::Displaced => "another socket took over; you are watching",
            ErrCode::Busy => "server is draining, shedding load or full",
            ErrCode::Capacity => "capacity reached",
            ErrCode::AlreadyPlaying => "a live game is in progress",
            ErrCode::BadTimeControl => "time control not allowed",
            ErrCode::RateLimited => "too many seeks or challenges",
            ErrCode::NoSuchChallenge => "no such challenge",
            ErrCode::NoRematch => "no rematch is open for this game",
            ErrCode::Private => "this game is not public",
        }
    }
}

fn put_str(buf: &mut BytesMut, s: &str) {
    buf.put_slice(s.as_bytes());
}

fn put_u64(buf: &mut BytesMut, mut n: u64) {
    let mut digits = [0u8; 20];
    let mut at = digits.len();
    loop {
        at -= 1;
        digits[at] = b'0' + (n % 10) as u8;
        n /= 10;
        if n == 0 {
            break;
        }
    }
    buf.put_slice(&digits[at..]);
}

fn put_bool(buf: &mut BytesMut, b: bool) {
    put_str(buf, if b { "true" } else { "false" });
}

fn put_color(buf: &mut BytesMut, color: Color) {
    buf.put_slice(match color {
        Color::White => b"\"w\"",
        Color::Black => b"\"b\"",
    });
}

/// `"text"` with JSON escapes. Fast path: nothing to escape.
fn put_json_str(buf: &mut BytesMut, s: &str) {
    buf.put_u8(b'"');
    let mut plain_from = 0;
    for (i, ch) in s.char_indices() {
        let esc: &[u8] = match ch {
            '"' => b"\\\"",
            '\\' => b"\\\\",
            '\n' => b"\\n",
            '\r' => b"\\r",
            '\t' => b"\\t",
            c if (c as u32) < 0x20 => b"\\u00",
            _ => continue,
        };
        buf.put_slice(&s.as_bytes()[plain_from..i]);
        buf.put_slice(esc);
        if esc == b"\\u00" {
            const HEX: &[u8; 16] = b"0123456789abcdef";
            let b = ch as u8;
            buf.put_u8(HEX[usize::from(b >> 4)]);
            buf.put_u8(HEX[usize::from(b & 15)]);
        }
        plain_from = i + ch.len_utf8();
    }
    buf.put_slice(&s.as_bytes()[plain_from..]);
    buf.put_u8(b'"');
}

fn put_gid(buf: &mut BytesMut, gid: &[u8; 8]) {
    buf.put_slice(b"\"g\":\"");
    buf.put_slice(gid);
    buf.put_u8(b'"');
}

/// A packed move as UCI bytes (`e2e4`, `e7e8q`) and their count (4 or 5). Packed moves in a game
/// are canonical and valid; an out-of-range promotion code has no promotion letter.
fn uci_bytes(packed: u16) -> ([u8; 5], usize) {
    let square = |bits: u16| [b'a' + (bits & 7) as u8, b'1' + ((bits >> 3) & 7) as u8];
    let (from, to) = (square(packed), square(packed >> 6));
    let mut out = [from[0], from[1], to[0], to[1], 0];
    match (packed >> 12) & 7 {
        1 => out[4] = b'n',
        2 => out[4] = b'b',
        3 => out[4] = b'r',
        4 => out[4] = b'q',
        _ => return (out, 4),
    }
    (out, 5)
}

/// Writes a packed move as UCI without allocating.
fn put_uci(buf: &mut BytesMut, packed: u16) {
    let (bytes, len) = uci_bytes(packed);
    buf.put_slice(&bytes[..len]);
}

/// A packed move as UCI text, for the REST API.
pub fn uci_text(packed: u16) -> String {
    let (bytes, len) = uci_bytes(packed);
    String::from_utf8_lossy(&bytes[..len]).into_owned()
}

fn open(buf: &mut BytesMut, t: &str) {
    buf.put_slice(b"{\"t\":\"");
    put_str(buf, t);
    buf.put_slice(b"\",\"d\":{");
}

fn close(buf: &mut BytesMut) {
    buf.put_slice(b"}}");
}

fn put_clock_pair(buf: &mut BytesMut, white_cs: u32, black_cs: u32) {
    buf.put_slice(b"\"c\":{\"w\":");
    put_u64(buf, u64::from(white_cs));
    buf.put_slice(b",\"b\":");
    put_u64(buf, u64::from(black_cs));
    buf.put_u8(b'}');
}

/// `move`: broadcast after a legal move. Clocks are the stored values after the move (lag
/// compensation and increment applied), `ts` the server wall time in ms of the receive stamp.
#[allow(clippy::too_many_arguments)]
pub fn write_move(
    buf: &mut BytesMut,
    gid: &[u8; 8],
    v: u32,
    packed: u16,
    san: &str,
    white_cs: u32,
    black_cs: u32,
    ts_ms: u64,
) {
    open(buf, "move");
    put_gid(buf, gid);
    buf.put_slice(b",\"v\":");
    put_u64(buf, u64::from(v));
    buf.put_slice(b",\"u\":\"");
    put_uci(buf, packed);
    buf.put_slice(b"\",\"s\":");
    put_json_str(buf, san);
    buf.put_u8(b',');
    put_clock_pair(buf, white_cs, black_cs);
    buf.put_slice(b",\"ts\":");
    put_u64(buf, ts_ms);
    close(buf);
}

/// `end`: the game is over. `status` is [`arena_core::game::Reason::as_str`] (or `aborted` for a
/// server abort), `result` the PGN token.
pub fn write_end(
    buf: &mut BytesMut,
    gid: &[u8; 8],
    v: u32,
    status: &str,
    result: &str,
    white_cs: u32,
    black_cs: u32,
) {
    end_fields(buf, gid, v, status, result, white_cs, black_cs);
    close(buf);
}

/// `end` of an archived game, the answer to a `sub` for a game that left memory. The same
/// fields plus `"arch":true`: the end is final, `v` is the game's plies plus one (not an event
/// count), the client adopts it without a gap check and takes no seat.
pub fn write_end_arch(
    buf: &mut BytesMut,
    gid: &[u8; 8],
    v: u32,
    status: &str,
    result: &str,
    white_cs: u32,
    black_cs: u32,
) {
    end_fields(buf, gid, v, status, result, white_cs, black_cs);
    buf.put_slice(b",\"arch\":true");
    close(buf);
}

fn end_fields(
    buf: &mut BytesMut,
    gid: &[u8; 8],
    v: u32,
    status: &str,
    result: &str,
    white_cs: u32,
    black_cs: u32,
) {
    open(buf, "end");
    put_gid(buf, gid);
    buf.put_slice(b",\"v\":");
    put_u64(buf, u64::from(v));
    buf.put_slice(b",\"st\":");
    put_json_str(buf, status);
    buf.put_slice(b",\"res\":");
    put_json_str(buf, result);
    buf.put_u8(b',');
    put_clock_pair(buf, white_cs, black_cs);
}

/// `offer`: a draw offer was made (`on`) or cleared by `by`'s opponent or a move.
pub fn write_offer(buf: &mut BytesMut, gid: &[u8; 8], v: u32, by: Color, on: bool) {
    open(buf, "offer");
    put_gid(buf, gid);
    buf.put_slice(b",\"v\":");
    put_u64(buf, u64::from(v));
    buf.put_slice(b",\"k\":\"draw\",\"by\":");
    put_color(buf, by);
    buf.put_slice(b",\"on\":");
    put_bool(buf, on);
    close(buf);
}

/// `presence`: who is connected; `claim` is the seconds until the present side may claim
/// abandonment (`0` = now), only while exactly one side is away and the game has started.
pub fn write_presence(
    buf: &mut BytesMut,
    gid: &[u8; 8],
    white: bool,
    black: bool,
    claim_secs: Option<u32>,
) {
    open(buf, "presence");
    put_gid(buf, gid);
    buf.put_slice(b",\"w\":");
    put_bool(buf, white);
    buf.put_slice(b",\"b\":");
    put_bool(buf, black);
    if let Some(secs) = claim_secs {
        buf.put_slice(b",\"claim\":");
        put_u64(buf, u64::from(secs));
    }
    close(buf);
}

/// `clock`: a correction (the clock resumed after a restart pause). Values are exact at `ts`.
pub fn write_clock(
    buf: &mut BytesMut,
    gid: &[u8; 8],
    white_cs: u32,
    black_cs: u32,
    run: Option<Color>,
    ts_ms: u64,
) {
    open(buf, "clock");
    put_gid(buf, gid);
    buf.put_u8(b',');
    put_clock_pair(buf, white_cs, black_cs);
    buf.put_slice(b",\"run\":");
    match run {
        Some(color) => put_color(buf, color),
        None => put_str(buf, "null"),
    }
    buf.put_slice(b",\"ts\":");
    put_u64(buf, ts_ms);
    close(buf);
}

/// `start`: a created game; `col` is the receiver's colour.
pub fn write_start(buf: &mut BytesMut, gid: &[u8; 8], col: Color) {
    open(buf, "start");
    put_gid(buf, gid);
    buf.put_slice(b",\"col\":");
    put_color(buf, col);
    close(buf);
}

/// `seek-ok`: the seek is in its pool (or already was); `id` is its source id, the one the
/// game's header carries.
pub fn write_seek_ok(buf: &mut BytesMut, id: u64) {
    open(buf, "seek-ok");
    buf.put_slice(b"\"id\":");
    put_u64(buf, id);
    close(buf);
}

/// `seek-end`: the seek left its pools without a game (`cancel`, or `expired`).
pub fn write_seek_end(buf: &mut BytesMut, why: &str) {
    open(buf, "seek-end");
    buf.put_slice(b"\"why\":");
    put_json_str(buf, why);
    close(buf);
}

/// `rematch`: the offer of `by` for the finished game `gid` is open (`on`, with its expiry
/// `exp_ms` in Unix ms) or over (`why`: `decline`, `cancel`, `expired` or `playing`).
pub fn write_rematch(
    buf: &mut BytesMut,
    gid: &[u8; 8],
    by: Color,
    on: bool,
    exp_ms: Option<u64>,
    why: Option<&str>,
) {
    open(buf, "rematch");
    put_gid(buf, gid);
    buf.put_slice(b",\"by\":");
    put_color(buf, by);
    buf.put_slice(b",\"on\":");
    put_bool(buf, on);
    if let Some(exp) = exp_ms {
        buf.put_slice(b",\"exp\":");
        put_u64(buf, exp);
    }
    if let Some(why) = why {
        buf.put_slice(b",\"why\":");
        put_json_str(buf, why);
    }
    close(buf);
}

/// `challenge-created`: the link token (32 hex digits, secret) and its expiry in Unix ms.
pub fn write_challenge_created(buf: &mut BytesMut, id: u64, token_hex: &str, exp_ms: u64) {
    open(buf, "challenge-created");
    buf.put_slice(b"\"id\":");
    put_u64(buf, id);
    buf.put_slice(b",\"token\":");
    put_json_str(buf, token_hex);
    buf.put_slice(b",\"exp\":");
    put_u64(buf, exp_ms);
    close(buf);
}

/// `err`: a refused command; `gid` is the game when known.
pub fn write_err(buf: &mut BytesMut, gid: Option<&[u8; 8]>, code: ErrCode) {
    open(buf, "err");
    if let Some(gid) = gid {
        put_gid(buf, gid);
        buf.put_u8(b',');
    }
    buf.put_slice(b"\"c\":\"");
    put_str(buf, code.as_str());
    buf.put_slice(b"\",\"m\":\"");
    put_str(buf, code.message());
    buf.put_u8(b'"');
    close(buf);
}

/// One player's side of a `rating` frame.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct RatingSideView {
    pub user: u64,
    pub before: i16,
    pub after: i16,
    pub rd: u16,
    pub delta: i16,
}

fn put_i64(buf: &mut BytesMut, n: i64) {
    if n < 0 {
        buf.put_u8(b'-');
    }
    put_u64(buf, n.unsigned_abs());
}

fn put_rating_side(buf: &mut BytesMut, side: &RatingSideView) {
    buf.put_slice(b"{\"u\":\"");
    put_u64(buf, side.user);
    buf.put_slice(b"\",\"before\":");
    put_i64(buf, i64::from(side.before));
    buf.put_slice(b",\"after\":");
    put_i64(buf, i64::from(side.after));
    buf.put_slice(b",\"rd\":");
    put_u64(buf, u64::from(side.rd));
    buf.put_slice(b",\"delta\":");
    put_i64(buf, i64::from(side.delta));
    buf.put_u8(b'}');
}

/// `rating`: the archive committed the rated game `gid` (D-57). `sides` is `Some([white, black])`
/// when both rating rows were updated (`"st":"applied"`, each side
/// `{"u","before","after","rd","delta"}`); `None` when the update was refused (`"st":"failed"`):
/// the ratings did not change and the frame carries no `w`/`b`. Sent to the two players only,
/// after the commit, so it may arrive before or after `end`.
pub fn write_rating(
    buf: &mut BytesMut,
    gid: &[u8; 8],
    perf: &str,
    sides: Option<&[RatingSideView; 2]>,
) {
    open(buf, "rating");
    put_gid(buf, gid);
    buf.put_slice(b",\"perf\":");
    put_json_str(buf, perf);
    match sides {
        Some([white, black]) => {
            buf.put_slice(b",\"st\":\"applied\",\"w\":");
            put_rating_side(buf, white);
            buf.put_slice(b",\"b\":");
            put_rating_side(buf, black);
        }
        None => buf.put_slice(b",\"st\":\"failed\""),
    }
    close(buf);
}

/// `reconnect`: the server is draining; reconnect after `after_ms`.
pub fn write_reconnect(buf: &mut BytesMut, after_ms: u32) {
    open(buf, "reconnect");
    buf.put_slice(b"\"after_ms\":");
    put_u64(buf, u64::from(after_ms));
    close(buf);
}

/// What the `hello` frame tells a freshly authenticated socket.
pub struct HelloView<'a> {
    pub user: u64,
    pub name: &'a str,
    /// Resume token and its expiry (Unix ms); `None` when no token could be issued.
    pub resume: Option<(&'a str, u64)>,
    /// Server wall clock in Unix milliseconds, to estimate the client's offset.
    pub ts_ms: u64,
    /// Heartbeat interval the client should use, and the silence after which the server closes.
    pub heartbeat_ms: u64,
    pub idle_ms: u64,
    /// The user's live game, if any: a client that lost its `start` can `sub` to it.
    pub game: Option<[u8; 8]>,
}

/// `hello`: the first server frame after a good auth frame.
pub fn write_hello(buf: &mut BytesMut, h: &HelloView<'_>) {
    open(buf, "hello");
    buf.put_slice(b"\"v\":1,\"u\":\"");
    put_u64(buf, h.user);
    buf.put_slice(b"\",\"name\":");
    put_json_str(buf, h.name);
    if let Some((token, expires_ms)) = h.resume {
        buf.put_slice(b",\"resume\":");
        put_json_str(buf, token);
        buf.put_slice(b",\"exp\":");
        put_u64(buf, expires_ms);
    }
    buf.put_slice(b",\"ts\":");
    put_u64(buf, h.ts_ms);
    buf.put_slice(b",\"hb\":");
    put_u64(buf, h.heartbeat_ms);
    buf.put_slice(b",\"idle\":");
    put_u64(buf, h.idle_ms);
    if let Some(gid) = &h.game {
        buf.put_u8(b',');
        put_gid(buf, gid);
    }
    close(buf);
}

/// `hello` of a guest socket (`GET /watch`, D-52), sent at once without an auth frame: no user,
/// name, resume token or game.
pub fn write_guest_hello(buf: &mut BytesMut, ts_ms: u64, heartbeat_ms: u64, idle_ms: u64) {
    open(buf, "hello");
    buf.put_slice(b"\"v\":1,\"guest\":true,\"ts\":");
    put_u64(buf, ts_ms);
    buf.put_slice(b",\"hb\":");
    put_u64(buf, heartbeat_ms);
    buf.put_slice(b",\"idle\":");
    put_u64(buf, idle_ms);
    close(buf);
}

/// `n`: the answer to a heartbeat, with the server wall clock; a fresh resume token rides along
/// when the old one is getting old.
pub fn write_pong(buf: &mut BytesMut, ts_ms: u64, resume: Option<(&str, u64)>) {
    open(buf, "n");
    buf.put_slice(b"\"ts\":");
    put_u64(buf, ts_ms);
    if let Some((token, expires_ms)) = resume {
        buf.put_slice(b",\"resume\":");
        put_json_str(buf, token);
        buf.put_slice(b",\"exp\":");
        put_u64(buf, expires_ms);
    }
    close(buf);
}

/// One side of a [`FullView`].
pub struct PlayerView<'a> {
    pub name: &'a str,
    pub rating: i16,
    pub online: bool,
}

/// Everything a `full` frame carries.
pub struct FullView<'a> {
    pub gid: &'a [u8; 8],
    pub v: u32,
    pub rated: bool,
    pub white: PlayerView<'a>,
    pub black: PlayerView<'a>,
    pub moves: &'a [u16],
    pub white_cs: u32,
    pub black_cs: u32,
    pub initial_cs: u32,
    pub increment_cs: u32,
    pub run: Option<Color>,
    pub ts_ms: u64,
    pub status: &'a str,
    pub result: &'a str,
    pub offer: Option<Color>,
    pub spectators: u32,
}

fn put_player(buf: &mut BytesMut, p: &PlayerView<'_>) {
    buf.put_slice(b"{\"u\":");
    put_json_str(buf, p.name);
    buf.put_slice(b",\"r\":");
    put_i64(buf, i64::from(p.rating));
    buf.put_slice(b",\"on\":");
    put_bool(buf, p.online);
    buf.put_u8(b'}');
}

/// `full`: the whole game state, the answer to `sub` and `resync`. Clock values are exact at
/// `ts`: when `run` is set the client counts that side down from `ts`.
pub fn write_full(buf: &mut BytesMut, f: &FullView<'_>) {
    open(buf, "full");
    put_gid(buf, f.gid);
    buf.put_slice(b",\"v\":");
    put_u64(buf, u64::from(f.v));
    buf.put_slice(b",\"rated\":");
    put_bool(buf, f.rated);
    buf.put_slice(b",\"w\":");
    put_player(buf, &f.white);
    buf.put_slice(b",\"b\":");
    put_player(buf, &f.black);
    buf.put_slice(b",\"moves\":\"");
    // The rules cap a game at MAX_PLIES, which keeps the frame under MAX_OUTBOUND_BYTES.
    let moves = &f.moves[..f.moves.len().min(arena_core::game::MAX_PLIES)];
    for (i, &packed) in moves.iter().enumerate() {
        if i > 0 {
            buf.put_u8(b' ');
        }
        put_uci(buf, packed);
    }
    buf.put_slice(b"\",\"c\":{\"w\":");
    put_u64(buf, u64::from(f.white_cs));
    buf.put_slice(b",\"b\":");
    put_u64(buf, u64::from(f.black_cs));
    buf.put_slice(b",\"init\":");
    put_u64(buf, u64::from(f.initial_cs));
    buf.put_slice(b",\"inc\":");
    put_u64(buf, u64::from(f.increment_cs));
    buf.put_slice(b",\"run\":");
    match f.run {
        Some(color) => put_color(buf, color),
        None => put_str(buf, "null"),
    }
    buf.put_slice(b",\"ts\":");
    put_u64(buf, f.ts_ms);
    buf.put_slice(b"},\"st\":");
    put_json_str(buf, f.status);
    buf.put_slice(b",\"res\":");
    put_json_str(buf, f.result);
    buf.put_slice(b",\"off\":");
    match f.offer {
        Some(color) => put_color(buf, color),
        None => put_str(buf, "null"),
    }
    buf.put_slice(b",\"spec\":");
    put_u64(buf, u64::from(f.spectators));
    close(buf);
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    const ID: &str = "0000000a";

    fn json(buf: &BytesMut) -> Value {
        serde_json::from_slice(buf).expect("valid json")
    }

    #[test]
    fn parses_every_client_frame() {
        let gid = GameId::parse(ID).unwrap();
        let mv = format!(r#"{{"t":"move","d":{{"g":"{ID}","u":"e2e4","l":12,"v":3}}}}"#);
        let ClientFrame::Move {
            game,
            uci,
            lag_cs,
            v,
        } = parse_client(&mv).unwrap()
        else {
            panic!("not a move");
        };
        assert_eq!(
            (game, uci.as_str(), lag_cs, v),
            (gid, "e2e4", Some(12), Some(3))
        );
        let cases = [
            ("resign", Action::Resign),
            ("abort", Action::Abort),
            ("draw-offer", Action::DrawOffer),
            ("draw-accept", Action::DrawAccept),
            ("draw-decline", Action::DrawDecline),
            ("claim-draw", Action::ClaimDraw),
            ("flag", Action::Flag),
            ("claim-abandon", Action::ClaimAbandon),
        ];
        for (t, action) in cases {
            let frame = format!(r#"{{"t":"{t}","d":{{"g":"{ID}"}}}}"#);
            assert_eq!(
                parse_client(&frame),
                Ok(ClientFrame::Act { game: gid, action })
            );
        }
        let sub = format!(r#"{{"t":"sub","d":{{"k":"game","id":"{ID}"}}}}"#);
        assert_eq!(parse_client(&sub), Ok(ClientFrame::SubGame { game: gid }));
        let unsub = format!(r#"{{"t":"unsub","d":{{"k":"game","id":"{ID}"}}}}"#);
        assert_eq!(
            parse_client(&unsub),
            Ok(ClientFrame::UnsubGame { game: gid })
        );
        let resync = format!(r#"{{"t":"resync","d":{{"g":"{ID}","v":9}}}}"#);
        assert_eq!(
            parse_client(&resync),
            Ok(ClientFrame::Resync { game: gid, v: 9 })
        );
    }

    #[test]
    fn rematch_frames_parse_and_the_server_frame_is_valid_json() {
        let game = GameId::parse(ID).unwrap();
        for (t, want) in [
            ("rematch-offer", ClientFrame::RematchOffer { game }),
            ("rematch-accept", ClientFrame::RematchAccept { game }),
            ("rematch-decline", ClientFrame::RematchDecline { game }),
        ] {
            let text = format!(r#"{{"t":"{t}","d":{{"g":"{ID}"}}}}"#);
            assert_eq!(parse_client(&text), Ok(want));
            assert_eq!(
                parse_client(&format!(r#"{{"t":"{t}"}}"#)),
                Err(WireError::Malformed)
            );
            assert_eq!(
                parse_client(&format!(r#"{{"t":"{t}","d":{{"g":"short"}}}}"#)),
                Err(WireError::Malformed)
            );
        }
        let mut buf = BytesMut::new();
        write_rematch(&mut buf, b"0000000a", Color::Black, true, Some(5), None);
        let v = json(&buf);
        assert_eq!(
            (v["t"].as_str(), v["d"]["g"].as_str(), v["d"]["by"].as_str()),
            (Some("rematch"), Some(ID), Some("b"))
        );
        assert_eq!(
            (v["d"]["on"].as_bool(), v["d"]["exp"].as_u64()),
            (Some(true), Some(5))
        );
        assert!(v["d"].get("why").is_none());
        buf.clear();
        write_rematch(
            &mut buf,
            b"0000000a",
            Color::White,
            false,
            None,
            Some("decline"),
        );
        let v = json(&buf);
        assert_eq!(
            (v["d"]["on"].as_bool(), v["d"]["why"].as_str()),
            (Some(false), Some("decline"))
        );
        assert!(v["d"].get("exp").is_none());
        buf.clear();
        write_err(&mut buf, None, ErrCode::NoRematch);
        assert_eq!(json(&buf)["d"]["c"], "no-rematch");
    }

    #[test]
    fn rating_frames_carry_both_sides_or_only_the_failure() {
        let gid = GameId::parse(ID).unwrap().encode();
        let mut buf = BytesMut::new();
        let side = |user, before, after, delta| RatingSideView {
            user,
            before,
            after,
            rd: 61,
            delta,
        };
        write_rating(
            &mut buf,
            &gid,
            "blitz",
            Some(&[side(7, 1500, 1508, 8), side(9, 1490, 1482, -8)]),
        );
        let v = json(&buf);
        assert_eq!(v["t"], "rating");
        assert_eq!(
            (v["d"]["g"].as_str(), v["d"]["perf"].as_str()),
            (Some(ID), Some("blitz"))
        );
        assert_eq!(v["d"]["st"], "applied");
        assert_eq!(
            v["d"]["w"],
            serde_json::json!({"u":"7","before":1500,"after":1508,"rd":61,"delta":8})
        );
        assert_eq!(
            v["d"]["b"],
            serde_json::json!({"u":"9","before":1490,"after":1482,"rd":61,"delta":-8})
        );
        buf.clear();
        write_rating(&mut buf, &gid, "bullet", None);
        let v = json(&buf);
        assert_eq!(v["d"]["st"], "failed");
        assert!(v["d"].get("w").is_none() && v["d"].get("b").is_none());
        buf.clear();
        write_err(&mut buf, Some(&gid), ErrCode::Private);
        let v = json(&buf);
        assert_eq!(
            (v["d"]["c"].as_str(), v["d"]["g"].as_str()),
            (Some("private"), Some(ID))
        );
    }

    #[test]
    fn unknown_type_and_other_topics_are_ignored() {
        assert_eq!(
            parse_client(r#"{"t":"zzz","d":{"x":[1,2]}}"#),
            Ok(ClientFrame::Ignored)
        );
        assert_eq!(
            parse_client(r#"{"t":"p","d":{"l":3}}"#),
            Ok(ClientFrame::Ping)
        );
        assert_eq!(parse_client(r#"{"t":"p"}"#), Ok(ClientFrame::Ping));
        assert_eq!(parse_client(r#"{"t":"n"}"#), Ok(ClientFrame::Ignored));
        assert_eq!(
            parse_client(r#"{"t":"auth","d":{"ticket":"x"}}"#),
            Ok(ClientFrame::Ignored),
            "a second auth frame is ignored"
        );
        let lobby = r#"{"t":"sub","d":{"k":"lobby"}}"#;
        assert_eq!(parse_client(lobby), Ok(ClientFrame::Ignored));
    }

    #[test]
    fn malformed_frames_are_errors() {
        let bad = [
            "",
            "null",
            "[]",
            r#"{"d":{}}"#,
            r#"{"t":"move"}"#,
            r#"{"t":"move","d":{"g":"0000000a"}}"#,
            r#"{"t":"move","d":{"g":"short","u":"e2e4"}}"#,
            r#"{"t":"move","d":{"g":"0000000a","u":"e2"}}"#,
            r#"{"t":"move","d":{"g":"0000000a","u":"e2e4e5"}}"#,
            r#"{"t":"move","d":{"g":"0000000a","u":"e2é4"}}"#,
            r#"{"t":"move","d":{"g":"0000000a","u":"e2e4","l":-1}}"#,
            r#"{"t":"resign","d":{"g":"0000000a"}} trailing"#,
            r#"{"t":"resign","d":5}"#,
            r#"{"t":"sub","d":{"k":"game"}}"#,
        ];
        for text in bad {
            assert_eq!(parse_client(text), Err(WireError::Malformed), "{text}");
        }
    }

    #[test]
    fn a_full_of_a_maximal_game_fits_the_outbound_cap() {
        let moves = vec![52 | (60 << 6) | (4 << 12); arena_core::game::MAX_PLIES + 50];
        let view = FullView {
            gid: b"0000000a",
            v: u32::MAX,
            rated: true,
            white: PlayerView {
                name: &"w".repeat(40),
                rating: -1500,
                online: true,
            },
            black: PlayerView {
                name: &"b".repeat(40),
                rating: 1500,
                online: true,
            },
            moves: &moves,
            white_cs: u32::MAX,
            black_cs: u32::MAX,
            initial_cs: u32::MAX,
            increment_cs: u32::MAX,
            run: Some(Color::White),
            ts_ms: u64::MAX,
            status: "variantEnd",
            result: "1/2-1/2",
            offer: Some(Color::Black),
            spectators: u32::MAX,
        };
        let mut buf = BytesMut::new();
        write_full(&mut buf, &view);
        assert!(buf.len() < MAX_OUTBOUND_BYTES, "{} bytes", buf.len());
        assert!(buf.len() > 85_000, "{} bytes", buf.len());
        let v: Value = serde_json::from_slice(&buf).unwrap();
        assert_eq!(
            v["d"]["moves"].as_str().unwrap().split(' ').count(),
            arena_core::game::MAX_PLIES
        );
    }

    #[test]
    fn escaped_strings_are_refused_because_they_cannot_be_borrowed() {
        let escaped = format!(r#"{{"t":"resign","d":{{"g":"0000{}u0030a"}}}}"#, '\\');
        assert_eq!(parse_client(&escaped), Err(WireError::Malformed));
    }

    const TOKEN: &str = "00112233445566778899aabbccddeeff";

    #[test]
    fn lobby_frames_are_validated() {
        let frame = |t: &str, d: &str| parse_client(&format!(r#"{{"t":"{t}","d":{d}}}"#));
        assert_eq!(
            frame("seek", r#"{"t":300,"i":2,"rated":true,"col":"w"}"#),
            Ok(ClientFrame::Seek {
                t: 300,
                i: 2,
                rated: true,
                col: ColorPref::White
            })
        );
        // `rated` and `col` default to casual and random.
        assert_eq!(
            frame("seek", r#"{"t":60,"i":0}"#),
            Ok(ClientFrame::Seek {
                t: 60,
                i: 0,
                rated: false,
                col: ColorPref::Random
            })
        );
        assert_eq!(
            parse_client(r#"{"t":"seek-cancel"}"#),
            Ok(ClientFrame::SeekCancel)
        );
        assert_eq!(
            frame("challenge", r#"{"to":"123","t":180,"i":0,"col":"b"}"#),
            Ok(ClientFrame::Challenge {
                to: Some(123),
                t: 180,
                i: 0,
                rated: false,
                col: ColorPref::Black
            })
        );
        assert_eq!(
            frame("challenge-accept", &format!(r#"{{"token":"{TOKEN}"}}"#)),
            Ok(ClientFrame::ChallengeAccept {
                token: [
                    0x00, 0x11, 0x22, 0x33, 0x44, 0x55, 0x66, 0x77, 0x88, 0x99, 0xaa, 0xbb, 0xcc,
                    0xdd, 0xee, 0xff
                ]
            })
        );
        // Syntax errors close the socket; numbers out of the lobby's range are the lobby's call.
        for (t, d) in [
            ("seek", r#"{"t":300}"#),
            ("seek", r#"{"t":-1,"i":0}"#),
            ("seek", r#"{"t":3.5,"i":0}"#),
            ("seek", r#"{"t":"300","i":0}"#),
            ("seek", r#"{"t":300,"i":0,"col":"x"}"#),
            ("seek", r#"{"t":300,"i":0,"rated":1}"#),
            ("seek", "null"),
            ("challenge", r#"{"to":123,"t":60,"i":0}"#),
            ("challenge", r#"{"to":"0","t":60,"i":0}"#),
            ("challenge", r#"{"to":"007","t":60,"i":0}"#),
            ("challenge", r#"{"to":"9007199254740992","t":60,"i":0}"#),
            ("challenge", r#"{"to":"-5","t":60,"i":0}"#),
            ("challenge-accept", r#"{"token":"00112233"}"#),
            (
                "challenge-accept",
                r#"{"token":"00112233445566778899AABBCCDDEEFF"}"#,
            ),
            ("challenge-accept", r#"{}"#),
        ] {
            assert_eq!(frame(t, d), Err(WireError::Malformed), "{t} {d}");
        }
        assert_eq!(
            frame("seek", r#"{"t":4294967295,"i":0}"#),
            Ok(ClientFrame::Seek {
                t: u32::MAX,
                i: 0,
                rated: false,
                col: ColorPref::Random
            })
        );
        assert_eq!(parse_user_id("9007199254740991"), Some((1 << 53) - 1));
    }

    #[test]
    fn lobby_server_frames_are_valid_json() {
        let mut buf = BytesMut::new();
        write_seek_ok(&mut buf, 42);
        assert_eq!(json(&buf)["d"]["id"], 42);
        buf.clear();
        write_seek_end(&mut buf, "expired");
        assert_eq!(json(&buf)["d"]["why"], "expired");
        buf.clear();
        write_challenge_created(&mut buf, 7, TOKEN, 1_900_000_000_000);
        let v = json(&buf);
        assert_eq!(
            (
                v["t"].as_str(),
                v["d"]["token"].as_str(),
                v["d"]["exp"].as_u64()
            ),
            (
                Some("challenge-created"),
                Some(TOKEN),
                Some(1_900_000_000_000)
            )
        );
        for code in [
            ErrCode::AlreadyPlaying,
            ErrCode::BadTimeControl,
            ErrCode::RateLimited,
            ErrCode::NoSuchChallenge,
            ErrCode::Busy,
        ] {
            buf.clear();
            write_err(&mut buf, None, code);
            assert_eq!(json(&buf)["d"]["c"], code.as_str());
        }
        assert_eq!(uci_text(52 | (60 << 6) | (4 << 12)), "e7e8q");
        assert_eq!(uci_text(12 | (28 << 6)), "e2e4");
    }

    #[test]
    fn oversized_frame_is_refused() {
        let pad = " ".repeat(MAX_FRAME_BYTES);
        let frame = format!(r#"{{"t":"zzz"}}{pad}"#);
        assert_eq!(parse_client(&frame), Err(WireError::TooLarge));
        let exact = format!(r#"{{"t":"zzz"}}{}"#, " ".repeat(MAX_FRAME_BYTES - 11));
        assert_eq!(exact.len(), MAX_FRAME_BYTES);
        assert_eq!(parse_client(&exact), Ok(ClientFrame::Ignored));
    }

    proptest::proptest! {
        /// The parser is total: any text, and any truncation or byte edit of a valid frame,
        /// yields a frame or an error, never a panic.
        #[test]
        fn parser_never_panics(text in "\\PC{0,300}", cut in 0usize..80, byte in 0u8..128, at in 0usize..80) {
            let _ = parse_client(&text);
            let valids = [
                format!(r#"{{"t":"move","d":{{"g":"{ID}","u":"e2e4","l":3,"v":1}}}}"#),
                r#"{"t":"seek","d":{"t":300,"i":2,"rated":true,"col":"w"}}"#.to_owned(),
                r#"{"t":"challenge","d":{"to":"123","t":60,"i":0,"col":"r"}}"#.to_owned(),
                format!(r#"{{"t":"challenge-accept","d":{{"token":"{TOKEN}"}}}}"#),
            ];
            for valid in valids {
                let _ = parse_client(&valid[..cut.min(valid.len())]);
                let mut edited = valid.into_bytes();
                let i = at % edited.len();
                edited[i] = byte;
                if let Ok(edited) = String::from_utf8(edited) {
                    let _ = parse_client(&edited);
                }
            }
        }
    }

    #[test]
    fn server_frames_are_valid_json() {
        let gid = b"0000000a";
        let mut buf = BytesMut::new();
        write_move(&mut buf, gid, 7, 12 | (28 << 6), "e4", 100, 200, 5);
        let v = json(&buf);
        assert_eq!(v["t"], "move");
        assert_eq!(v["d"]["v"], 7);
        assert_eq!(v["d"]["c"]["b"], 200);
        assert_eq!(v["d"]["u"], "e2e4");
        buf.clear();
        // e7e8q: from e7 = 52, to e8 = 60, promotion queen = 4
        write_move(
            &mut buf,
            gid,
            1,
            52 | (60 << 6) | (4 << 12),
            "e8=Q+",
            1,
            2,
            3,
        );
        assert_eq!(json(&buf)["d"]["u"], "e7e8q");
        buf.clear();
        write_end(&mut buf, gid, 9, "mate", "1-0", 10, 0);
        assert_eq!(json(&buf)["d"]["res"], "1-0");
        assert!(json(&buf)["d"].get("arch").is_none());
        buf.clear();
        write_end_arch(&mut buf, gid, 10, "resign", "0-1", 7, 8);
        assert_eq!(
            std::str::from_utf8(&buf).unwrap(),
            "{\"t\":\"end\",\"d\":{\"g\":\"0000000a\",\"v\":10,\"st\":\"resign\",\"res\":\"0-1\",\"c\":{\"w\":7,\"b\":8},\"arch\":true}}"
        );
        buf.clear();
        write_offer(&mut buf, gid, 4, Color::Black, false);
        let v = json(&buf);
        assert_eq!(
            (v["d"]["by"].as_str(), v["d"]["on"].as_bool()),
            (Some("b"), Some(false))
        );
        buf.clear();
        write_presence(&mut buf, gid, true, false, Some(10));
        assert_eq!(json(&buf)["d"]["claim"], 10);
        buf.clear();
        write_presence(&mut buf, gid, true, true, None);
        assert!(json(&buf)["d"].get("claim").is_none());
        buf.clear();
        write_clock(&mut buf, gid, 5, 6, None, 77);
        assert!(json(&buf)["d"]["run"].is_null());
        buf.clear();
        write_start(&mut buf, gid, Color::White);
        assert_eq!(json(&buf)["d"]["col"], "w");
        buf.clear();
        write_err(&mut buf, Some(gid), ErrCode::Illegal);
        assert_eq!(json(&buf)["d"]["c"], "illegal");
        buf.clear();
        write_err(&mut buf, None, ErrCode::Gone);
        assert!(json(&buf)["d"].get("g").is_none());
        buf.clear();
        write_reconnect(&mut buf, 1500);
        assert_eq!(json(&buf)["d"]["after_ms"], 1500);
        buf.clear();
        write_hello(
            &mut buf,
            &HelloView {
                user: u64::MAX,
                name: "Nguyễn \"A\"",
                resume: Some(("r1.abcd", 99)),
                ts_ms: 5,
                heartbeat_ms: 10_000,
                idle_ms: 30_000,
                game: Some(*b"0000000a"),
            },
        );
        let v = json(&buf);
        assert_eq!(v["t"], "hello");
        assert_eq!(v["d"]["u"], "18446744073709551615");
        assert_eq!(v["d"]["name"], "Nguyễn \"A\"");
        assert_eq!(v["d"]["g"], "0000000a");
        assert_eq!(
            (v["d"]["resume"].as_str(), v["d"]["exp"].as_u64()),
            (Some("r1.abcd"), Some(99))
        );
        assert_eq!(
            (
                v["d"]["hb"].as_u64(),
                v["d"]["idle"].as_u64(),
                v["d"]["v"].as_u64()
            ),
            (Some(10_000), Some(30_000), Some(1))
        );
        buf.clear();
        write_hello(
            &mut buf,
            &HelloView {
                user: 1,
                name: "a",
                resume: None,
                ts_ms: 5,
                heartbeat_ms: 1,
                idle_ms: 2,
                game: None,
            },
        );
        assert!(json(&buf)["d"].get("resume").is_none());
        buf.clear();
        write_guest_hello(&mut buf, 1_765_000_000_000, 10_000, 30_000);
        assert_eq!(
            json(&buf),
            serde_json::json!({"t": "hello", "d": {
                "v": 1, "guest": true, "ts": 1_765_000_000_000u64, "hb": 10_000, "idle": 30_000
            }})
        );
        buf.clear();
        write_pong(&mut buf, 77, None);
        let v = json(&buf);
        assert_eq!(
            (v["t"].as_str(), v["d"]["ts"].as_u64()),
            (Some("n"), Some(77))
        );
        assert!(v["d"].get("resume").is_none());
        buf.clear();
        write_pong(&mut buf, 77, Some(("r1.zz", 123)));
        assert_eq!(json(&buf)["d"]["resume"], "r1.zz");
    }

    #[test]
    fn full_frame_escapes_names_and_lists_moves() {
        let moves = [12 | (28 << 6), 52 | (36 << 6)];
        let view = FullView {
            gid: b"0000000a",
            v: 2,
            rated: true,
            white: PlayerView {
                name: "a\"b\\c\n\u{1}é",
                rating: 1500,
                online: true,
            },
            black: PlayerView {
                name: "bob",
                rating: -3,
                online: false,
            },
            moves: &moves,
            white_cs: 6000,
            black_cs: 5900,
            initial_cs: 6000,
            increment_cs: 0,
            run: Some(Color::White),
            ts_ms: 123,
            status: "started",
            result: "*",
            offer: None,
            spectators: 4,
        };
        let mut buf = BytesMut::new();
        write_full(&mut buf, &view);
        let v = json(&buf);
        assert_eq!(v["d"]["w"]["u"], "a\"b\\c\n\u{1}é");
        assert_eq!(v["d"]["b"]["r"], -3);
        assert_eq!(v["d"]["moves"], "e2e4 e7e5");
        assert_eq!(v["d"]["c"]["run"], "w");
        assert!(v["d"]["off"].is_null());
        assert_eq!(v["d"]["spec"], 4);
    }
}
