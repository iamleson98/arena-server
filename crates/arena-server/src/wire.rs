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
use bytes::{BufMut, BytesMut};
use serde::Deserialize;
use serde_json::value::RawValue;
use thiserror::Error;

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

/// A validated client frame about one game, or the heartbeat. Messages of other layers (lobby,
/// chat, seeks) and unknown types are [`ClientFrame::Ignored`] here.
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

fn body<'a, T: Deserialize<'a>>(d: Option<&'a RawValue>) -> Result<T, WireError> {
    let raw = d.ok_or(WireError::Malformed)?;
    serde_json::from_str(raw.get()).map_err(|_| WireError::Malformed)
}

fn game_id(text: &str) -> Result<GameId, WireError> {
    GameId::parse(text).map_err(|_| WireError::Malformed)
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
    /// The server is draining.
    Busy,
    /// A cap (games or spectators) is reached.
    Capacity,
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
            ErrCode::NoOffer => "no draw offer from the opponent",
            ErrCode::NotAbortable => "only before ply 2",
            ErrCode::NoClaim => "no draw is claimable",
            ErrCode::Cooldown => "draw offer cooldown",
            ErrCode::NotFlagged => "the opponent is not out of time",
            ErrCode::ClaimEarly => "the claim window has not passed",
            ErrCode::OpponentPresent => "the opponent is present",
            ErrCode::Away => "socket is marked away",
            ErrCode::Displaced => "another socket took over; you are watching",
            ErrCode::Busy => "server is draining",
            ErrCode::Capacity => "capacity reached",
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

/// Writes a packed move as UCI (`e2e4`, `e7e8q`) without allocating. Packed moves in a game are
/// canonical and valid; an out-of-range promotion code writes no promotion letter.
fn put_uci(buf: &mut BytesMut, packed: u16) {
    let square = |bits: u16| [b'a' + (bits & 7) as u8, b'1' + ((bits >> 3) & 7) as u8];
    buf.put_slice(&square(packed));
    buf.put_slice(&square(packed >> 6));
    match (packed >> 12) & 7 {
        1 => buf.put_u8(b'n'),
        2 => buf.put_u8(b'b'),
        3 => buf.put_u8(b'r'),
        4 => buf.put_u8(b'q'),
        _ => {}
    }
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
    close(buf);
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
    if p.rating < 0 {
        buf.put_u8(b'-');
    }
    put_u64(buf, u64::from(p.rating.unsigned_abs()));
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
            let valid = format!(r#"{{"t":"move","d":{{"g":"{ID}","u":"e2e4","l":3,"v":1}}}}"#);
            let _ = parse_client(&valid[..cut.min(valid.len())]);
            let mut edited = valid.into_bytes();
            let i = at % edited.len();
            edited[i] = byte;
            if let Ok(edited) = String::from_utf8(edited) {
                let _ = parse_client(&edited);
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
            },
        );
        let v = json(&buf);
        assert_eq!(v["t"], "hello");
        assert_eq!(v["d"]["u"], "18446744073709551615");
        assert_eq!(v["d"]["name"], "Nguyễn \"A\"");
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
            },
        );
        assert!(json(&buf)["d"].get("resume").is_none());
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
