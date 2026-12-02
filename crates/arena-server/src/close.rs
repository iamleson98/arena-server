//! Why a socket ended, and the WebSocket close code that tells the client (`docs/PROTOCOL.md`,
//! "Socket lifecycle"). The reasons are a closed set so metrics labels stay bounded.

use crate::wire::CLOSE_BAD_FRAME;

/// Authentication failed: no auth frame in time, not an auth frame, or a rejected ticket. One
/// code for every cause, so a client learns nothing about which check failed.
pub const CLOSE_UNAUTHORIZED: u16 = 4401;
/// The socket's outbound queue overflowed, a write timed out, or it stopped answering
/// heartbeats: reconnect and ask for a `full`.
pub const CLOSE_SLOW: u16 = 4408;
/// A newer socket of the same user pushed this one out (per-user socket cap). The client must
/// not reconnect by itself: two tabs would evict each other forever.
pub const CLOSE_REPLACED: u16 = 4409;
/// The user's access was revoked by an operator (deny list): the client must not reconnect
/// until told it may, and a new ticket would be refused as well.
pub const CLOSE_REVOKED: u16 = 4403;
/// The socket sent more than its token bucket allows.
pub const CLOSE_RATE_LIMITED: u16 = 4429;
/// The server is full, draining or shedding load: retry after the delay in the reason text.
pub const CLOSE_OVERLOADED: u16 = 4503;
/// The server is restarting (standard "service restart"); a `reconnect` frame carried the delay.
pub const CLOSE_RESTART: u16 = 1012;

/// Why a socket ended. `repr(u8)` values are stored in an atomic; `0` means "not closing".
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
#[repr(u8)]
pub enum CloseReason {
    /// The peer closed or the connection dropped: nothing to send.
    PeerClosed = 1,
    /// Read error or a frame the parser refused (4400).
    BadFrame = 2,
    /// Authentication failed (4401).
    AuthFailed = 3,
    /// Outbound queue full (4408).
    SlowConsumer = 4,
    /// No inbound frame for longer than the idle timeout (4408).
    Silent = 5,
    /// Pushed out by a newer socket of the same user (4409).
    Replaced = 6,
    /// Token bucket empty (4429).
    RateLimited = 7,
    /// Capacity, shedding or drain (4503).
    Overloaded = 8,
    /// Graceful shutdown (1012).
    Draining = 9,
    /// A write failed or timed out: the peer is gone or not reading.
    WriteFailed = 10,
    /// The shard queue is closed: the process is stopping.
    ShardGone = 11,
    /// The user is on the deny list (4403).
    Revoked = 12,
}

impl CloseReason {
    pub const ALL: [CloseReason; 12] = [
        CloseReason::PeerClosed,
        CloseReason::BadFrame,
        CloseReason::AuthFailed,
        CloseReason::SlowConsumer,
        CloseReason::Silent,
        CloseReason::Replaced,
        CloseReason::RateLimited,
        CloseReason::Overloaded,
        CloseReason::Draining,
        CloseReason::WriteFailed,
        CloseReason::ShardGone,
        CloseReason::Revoked,
    ];

    pub const fn as_u8(self) -> u8 {
        self as u8
    }

    pub fn from_u8(raw: u8) -> Option<Self> {
        Self::ALL.into_iter().find(|r| r.as_u8() == raw)
    }

    /// Index into a per-reason counter array.
    pub const fn index(self) -> usize {
        self as usize - 1
    }

    /// Metrics label.
    pub const fn label(self) -> &'static str {
        match self {
            CloseReason::PeerClosed => "peer",
            CloseReason::BadFrame => "bad_frame",
            CloseReason::AuthFailed => "auth",
            CloseReason::SlowConsumer => "slow",
            CloseReason::Silent => "silent",
            CloseReason::Replaced => "replaced",
            CloseReason::RateLimited => "rate",
            CloseReason::Overloaded => "overloaded",
            CloseReason::Draining => "draining",
            CloseReason::WriteFailed => "write",
            CloseReason::ShardGone => "shard_gone",
            CloseReason::Revoked => "revoked",
        }
    }

    /// The close code sent to the peer; `None` when no close frame can or need be sent.
    pub const fn code(self) -> Option<u16> {
        match self {
            CloseReason::PeerClosed | CloseReason::WriteFailed => None,
            CloseReason::BadFrame => Some(CLOSE_BAD_FRAME),
            CloseReason::AuthFailed => Some(CLOSE_UNAUTHORIZED),
            CloseReason::SlowConsumer | CloseReason::Silent => Some(CLOSE_SLOW),
            CloseReason::Replaced => Some(CLOSE_REPLACED),
            CloseReason::RateLimited => Some(CLOSE_RATE_LIMITED),
            CloseReason::Overloaded | CloseReason::ShardGone => Some(CLOSE_OVERLOADED),
            CloseReason::Draining => Some(CLOSE_RESTART),
            CloseReason::Revoked => Some(CLOSE_REVOKED),
        }
    }

    /// Short English text for the close frame (at most 123 bytes). It never says which
    /// authentication check failed. `Overloaded` carries a `retry-after` in seconds.
    pub fn text(self, retry_after_s: u32) -> String {
        match self {
            CloseReason::Overloaded | CloseReason::ShardGone => {
                format!("retry-after={retry_after_s}")
            }
            CloseReason::BadFrame => "bad frame".to_owned(),
            CloseReason::AuthFailed => "unauthorized".to_owned(),
            CloseReason::SlowConsumer => "slow consumer".to_owned(),
            CloseReason::Silent => "heartbeat timeout".to_owned(),
            CloseReason::Replaced => "replaced by a newer socket".to_owned(),
            CloseReason::RateLimited => "rate limited".to_owned(),
            CloseReason::Draining => "restart".to_owned(),
            CloseReason::Revoked => "access revoked".to_owned(),
            CloseReason::PeerClosed | CloseReason::WriteFailed => String::new(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn indexes_and_round_trips_cover_every_reason() {
        for (i, reason) in CloseReason::ALL.into_iter().enumerate() {
            assert_eq!(reason.index(), i);
            assert_eq!(CloseReason::from_u8(reason.as_u8()), Some(reason));
            assert!(reason.text(30).len() <= 123);
        }
        assert_eq!(CloseReason::from_u8(0), None);
        assert_eq!(CloseReason::from_u8(200), None);
    }

    #[test]
    fn codes_match_the_documented_table() {
        assert_eq!(CloseReason::AuthFailed.code(), Some(4401));
        assert_eq!(CloseReason::SlowConsumer.code(), Some(4408));
        assert_eq!(CloseReason::Silent.code(), Some(4408));
        assert_eq!(CloseReason::Replaced.code(), Some(4409));
        assert_eq!(CloseReason::RateLimited.code(), Some(4429));
        assert_eq!(CloseReason::Overloaded.code(), Some(4503));
        assert_eq!(CloseReason::Draining.code(), Some(1012));
        assert_eq!(CloseReason::BadFrame.code(), Some(4400));
        assert_eq!(CloseReason::Revoked.code(), Some(4403));
        assert_eq!(CloseReason::PeerClosed.code(), None);
        assert_eq!(CloseReason::Overloaded.text(30), "retry-after=30");
    }
}
