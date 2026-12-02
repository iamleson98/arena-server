//! The server's frames as the bot reads them (`docs/PROTOCOL.md` sections 3 and 5) and the
//! commands it sends. Unknown fields are ignored; a frame that does not parse is counted by the
//! caller, never trusted.

use serde::de::IgnoredAny;
use serde::{Deserialize, Serialize};
use serde_json::json;

/// A side of the board.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
pub enum Side {
    #[serde(rename = "w")]
    White,
    #[serde(rename = "b")]
    Black,
}

impl Side {
    pub fn index(self) -> usize {
        match self {
            Side::White => 0,
            Side::Black => 1,
        }
    }

    pub fn other(self) -> Side {
        match self {
            Side::White => Side::Black,
            Side::Black => Side::White,
        }
    }

    /// The side that plays the move with this zero-based index.
    pub fn of_ply(ply: usize) -> Side {
        if ply.is_multiple_of(2) {
            Side::White
        } else {
            Side::Black
        }
    }
}

/// Clock values in centiseconds; signed so a negative value is reported, not hidden.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Clocks {
    pub w: i64,
    pub b: i64,
}

impl Clocks {
    pub fn get(self, side: Side) -> i64 {
        match side {
            Side::White => self.w,
            Side::Black => self.b,
        }
    }
}

#[derive(Debug, Deserialize)]
pub struct Hello {
    pub u: String,
    pub resume: Option<String>,
    #[serde(default)]
    pub hb: u64,
    pub g: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct Start {
    pub g: String,
    pub col: Side,
}

#[derive(Debug, Deserialize)]
pub struct PlayerView {
    pub u: String,
}

#[derive(Debug, Deserialize)]
pub struct FullClock {
    pub w: i64,
    pub b: i64,
    pub init: u32,
    pub inc: u32,
    pub run: Option<Side>,
}

#[derive(Debug, Deserialize)]
pub struct Full {
    pub g: String,
    pub v: u32,
    pub rated: bool,
    pub w: PlayerView,
    pub b: PlayerView,
    pub moves: String,
    pub c: FullClock,
    pub st: String,
    #[serde(default)]
    pub res: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct MoveFrame {
    pub g: String,
    pub v: u32,
    pub u: String,
    pub c: Clocks,
}

#[derive(Debug, Deserialize)]
pub struct EndFrame {
    pub g: String,
    pub v: u32,
    pub st: String,
    pub res: String,
    pub c: Clocks,
    /// The result of an archived game, the answer to a `sub` for a game that left memory: final,
    /// `v` is the plies plus one (no gap check) and the sender holds no seat.
    #[serde(default)]
    pub arch: bool,
}

#[derive(Debug, Deserialize)]
pub struct OfferFrame {
    pub g: String,
    pub v: u32,
    pub by: Side,
    pub on: bool,
}

#[derive(Debug, Deserialize)]
pub struct ClockFrame {
    pub g: String,
    pub c: Clocks,
}

#[derive(Debug, Deserialize)]
pub struct ErrFrame {
    #[serde(default)]
    pub g: Option<String>,
    pub c: String,
}

#[derive(Debug, Deserialize)]
pub struct Reconnect {
    pub after_ms: u64,
}

#[derive(Debug, Deserialize)]
pub struct Heartbeat {
    pub resume: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(tag = "t", content = "d", rename_all = "kebab-case")]
pub enum Frame {
    Hello(Hello),
    Start(Start),
    Full(Box<Full>),
    Move(MoveFrame),
    End(EndFrame),
    Offer(OfferFrame),
    Clock(ClockFrame),
    Err(ErrFrame),
    Reconnect(Reconnect),
    SeekOk(IgnoredAny),
    SeekEnd(IgnoredAny),
    N(Heartbeat),
    Presence(IgnoredAny),
    ChallengeCreated(IgnoredAny),
    #[serde(other)]
    Other,
}

/// The end statuses of `docs/PROTOCOL.md` section 3; any other `st` in a `full` means the game
/// is still running.
pub fn is_end_status(st: &str) -> bool {
    matches!(
        st,
        "mate"
            | "resign"
            | "stalemate"
            | "draw"
            | "repetition"
            | "fifty"
            | "insufficient"
            | "timeout"
            | "outoftime"
            | "aborted"
            | "noStart"
            | "abandon"
            | "variantEnd"
    )
}

// ---- commands -------------------------------------------------------------------------

pub fn auth_ticket(ticket: &str) -> String {
    json!({"t": "auth", "d": {"ticket": ticket}}).to_string()
}

pub fn auth_resume(token: &str) -> String {
    json!({"t": "auth", "d": {"resume": token}}).to_string()
}

pub fn heartbeat() -> String {
    r#"{"t":"p"}"#.to_owned()
}

pub fn seek(initial_s: u32, inc_s: u32, rated: bool) -> String {
    json!({"t": "seek", "d": {"t": initial_s, "i": inc_s, "rated": rated}}).to_string()
}

pub fn seek_cancel() -> String {
    r#"{"t":"seek-cancel"}"#.to_owned()
}

pub fn sub(game: &str) -> String {
    json!({"t": "sub", "d": {"k": "game", "id": game}}).to_string()
}

pub fn unsub(game: &str) -> String {
    json!({"t": "unsub", "d": {"k": "game", "id": game}}).to_string()
}

pub fn play(game: &str, uci: &str) -> String {
    json!({"t": "move", "d": {"g": game, "u": uci}}).to_string()
}

pub fn resync(game: &str, v: u32) -> String {
    json!({"t": "resync", "d": {"g": game, "v": v}}).to_string()
}

/// `resign`, `abort`, `draw-offer`, `draw-accept`, `draw-decline`.
pub fn action(kind: &str, game: &str) -> String {
    json!({"t": kind, "d": {"g": game}}).to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn frames_parse_and_unknown_fields_are_ignored() {
        let f: Frame = serde_json::from_str(
            r#"{"t":"move","d":{"g":"0000000a","v":3,"u":"e2e4","s":"e4","c":{"w":100,"b":99},"ts":5,"x":1}}"#,
        )
        .unwrap();
        assert!(matches!(f, Frame::Move(m) if m.v == 3 && m.c.b == 99));
        let f: Frame = serde_json::from_str(
            r#"{"t":"end","d":{"g":"0000000a","v":8,"st":"resign","res":"1-0","c":{"w":1,"b":2},"arch":true}}"#,
        )
        .unwrap();
        assert!(matches!(f, Frame::End(e) if e.arch && e.v == 8));
        let f: Frame = serde_json::from_str(
            r#"{"t":"end","d":{"g":"0000000a","v":8,"st":"resign","res":"1-0","c":{"w":1,"b":2}}}"#,
        )
        .unwrap();
        assert!(matches!(f, Frame::End(e) if !e.arch));
        let f: Frame = serde_json::from_str(r#"{"t":"seek-ok","d":{"id":1}}"#).unwrap();
        assert!(matches!(f, Frame::SeekOk(_)));
        // A frame type the protocol does not list is a parse error, which the run reports.
        assert!(serde_json::from_str::<Frame>(r#"{"t":"something-new","d":{"a":1}}"#).is_err());
        let f: Frame = serde_json::from_str(r#"{"t":"seek-cancel"}"#).unwrap();
        assert!(matches!(f, Frame::Other));
        let f: Frame = serde_json::from_str(
            r#"{"t":"full","d":{"g":"0000000a","v":0,"rated":true,"w":{"u":"p1","r":1500,"on":true},"b":{"u":"p2","r":1500,"on":true},"moves":"","c":{"w":18000,"b":18000,"init":18000,"inc":0,"run":null,"ts":1},"st":"started","res":"*","off":null,"spec":0}}"#,
        )
        .unwrap();
        assert!(matches!(f, Frame::Full(full) if full.c.run.is_none() && !is_end_status(&full.st)));
    }

    #[test]
    fn plies_alternate_from_white() {
        assert_eq!(Side::of_ply(0), Side::White);
        assert_eq!(Side::of_ply(3), Side::Black);
        assert_eq!(Side::White.other(), Side::Black);
    }
}
