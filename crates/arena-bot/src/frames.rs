//! The server's frames as the bot reads them (`docs/PROTOCOL.md` sections 3 and 5) and the
//! commands it sends. Unknown fields are ignored; a frame that does not parse is counted by the
//! caller, never trusted.

use serde::de::Error as _;
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::json;
use serde_json::value::RawValue;
use std::borrow::Cow;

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
    /// The user id; absent on a guest socket (`"guest":true`).
    #[serde(default)]
    pub u: Option<String>,
    #[serde(default)]
    pub guest: bool,
    #[serde(default)]
    pub ts: u64,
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
    /// When the server applied the move (Unix ms): a watcher's fan-out latency starts here.
    #[serde(default)]
    pub ts: u64,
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

#[derive(Debug, Default, Deserialize)]
pub struct Heartbeat {
    pub resume: Option<String>,
}

/// A player's rating change in a `rating` frame.
#[derive(Debug, Deserialize)]
pub struct RatingSide {
    pub u: String,
    pub before: i64,
    pub after: i64,
    pub rd: i64,
    pub delta: i64,
}

/// `rating` (D-57): sent to both players of a rated game after its archive commit; not an event
/// (no `v`), matched by `g`. `failed` carries no sides.
#[derive(Debug, Deserialize)]
pub struct RatingFrame {
    pub g: String,
    pub perf: String,
    pub st: String,
    #[serde(default)]
    pub w: Option<RatingSide>,
    #[serde(default)]
    pub b: Option<RatingSide>,
}

/// A server frame `{"t":..,"d":..}`. A `t` the bot does not know parses as [`Frame::Other`]
/// whatever its `d`, so a newer server's frames are tolerated; a known `t` whose `d` does not
/// match its shape is an error, which the caller counts.
#[derive(Debug)]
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
    Rating(RatingFrame),
    SeekOk,
    SeekEnd,
    N(Heartbeat),
    Presence,
    ChallengeCreated,
    Other,
}

impl<'de> Deserialize<'de> for Frame {
    fn deserialize<D: Deserializer<'de>>(de: D) -> Result<Self, D::Error> {
        #[derive(Deserialize)]
        struct Envelope<'a> {
            #[serde(borrow)]
            t: Cow<'a, str>,
            #[serde(borrow, default)]
            d: Option<&'a RawValue>,
        }
        fn body<'a, T: Deserialize<'a>, E: serde::de::Error>(
            d: Option<&'a RawValue>,
        ) -> Result<T, E> {
            let raw = d.ok_or_else(|| E::missing_field("d"))?;
            serde_json::from_str(raw.get()).map_err(E::custom)
        }
        let env = Envelope::deserialize(de)?;
        let d = env.d;
        Ok(match &*env.t {
            "hello" => Frame::Hello(body(d)?),
            "start" => Frame::Start(body(d)?),
            "full" => Frame::Full(Box::new(body(d)?)),
            "move" => Frame::Move(body(d)?),
            "end" => Frame::End(body(d)?),
            "offer" => Frame::Offer(body(d)?),
            "clock" => Frame::Clock(body(d)?),
            "err" => Frame::Err(body(d)?),
            "reconnect" => Frame::Reconnect(body(d)?),
            "rating" => Frame::Rating(body(d)?),
            "seek-ok" => Frame::SeekOk,
            "seek-end" => Frame::SeekEnd,
            "n" => Frame::N(match d {
                Some(raw) => serde_json::from_str(raw.get()).map_err(D::Error::custom)?,
                None => Heartbeat::default(),
            }),
            "presence" => Frame::Presence,
            "challenge-created" => Frame::ChallengeCreated,
            _ => Frame::Other,
        })
    }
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
        assert!(matches!(f, Frame::Move(m) if m.v == 3 && m.c.b == 99 && m.ts == 5));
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
        assert!(matches!(f, Frame::SeekOk));
        // A frame type the bot does not know is tolerated, with or without a body; a known type
        // with a broken body is an error, which the run reports.
        let f: Frame = serde_json::from_str(r#"{"t":"something-new","d":{"a":1}}"#).unwrap();
        assert!(matches!(f, Frame::Other));
        assert!(serde_json::from_str::<Frame>(r#"{"t":"move","d":{"g":"0000000a"}}"#).is_err());
        assert!(serde_json::from_str::<Frame>(r#"{"t":"move"}"#).is_err());
        let f: Frame = serde_json::from_str(r#"{"t":"n"}"#).unwrap();
        assert!(matches!(f, Frame::N(h) if h.resume.is_none()));
        let f: Frame = serde_json::from_str(
            r#"{"t":"rating","d":{"g":"0000000a","perf":"blitz","st":"applied","w":{"u":"1","before":1500,"after":1512,"rd":180,"delta":12},"b":{"u":"2","before":1500,"after":1488,"rd":180,"delta":-12}}}"#,
        )
        .unwrap();
        assert!(
            matches!(f, Frame::Rating(r) if r.w.as_ref().is_some_and(|w| w.delta == 12) && r.b.is_some())
        );
        let f: Frame = serde_json::from_str(
            r#"{"t":"rating","d":{"g":"0000000a","perf":"blitz","st":"failed"}}"#,
        )
        .unwrap();
        assert!(matches!(f, Frame::Rating(r) if r.st == "failed" && r.w.is_none()));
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
