//! Inputs, effects and identifiers of the shard core.
//!
//! # Journal and writer contract
//!
//! - Every record in `Effects::journal` raises the shard's journal sequence by one; a frame
//!   with `gate = Some(n)` is released only once the writer committed `n` records of this
//!   shard. `start` waits for `Create`, `end` (and a `full` of a finished game) for `End`, so a
//!   crash cannot resurrect a game whose start or result a player has seen.
//! - The writer takes whole batches (`JournalBuf::take`) and commits **one transaction per
//!   taken batch** covering the journal records and the batch's [`Ended`] records. The shard
//!   already emits `JournalRec::End` for every ended game: the writer must not append a second
//!   `End` when it processes `Ended`.
//! - Rotation: the store driver (1) switches the writer to the new journal table, (2) sends
//!   `Input::Snapshot { begin: true, .. }` and then further steps until
//!   [`SnapshotProgress::wrapped`], (3) confirms the pass (drops the old table) only when
//!   `Shared::rotation_confirmed` says the writer committed `seq_mark`. A capture failure sets
//!   [`SnapshotProgress::failed`]: the pass never wraps and must not be confirmed.
//! - Recovery: a recovered game's only durable copy is in the journal tables the process read at
//!   start, and the first rotation drops the older one. So every successful `Input::Recover` of
//!   a live game journals a `Snapshot` of it at once (into the writer's current table), and a
//!   game that cannot be recovered (corrupt journal, shard full) is ended as aborted and unrated
//!   (`End` record plus [`Ended`]) so it is archived and not silently lost. The driver sends
//!   `Input::ExpectRecoveries { count }` before the `count` `Input::Recover`s of a shard; until
//!   every outcome is known (`ShardCore::recoveries_pending() == 0`, mirrored by
//!   `Shared::recoveries_pending`) a snapshot pass makes no progress and reports
//!   [`SnapshotProgress::deferred`], so no rotation can drop the old table under a recovery that
//!   has not been journaled yet.
//! - Time is the process-wide monotonic clock (`shard::mono_now_cs`): shard time and the
//!   `recv_cs` stamps of sockets must come from it.

use std::sync::Arc;

use arena_core::clock::{ClockConfig, FLAG_DRAIN_SLACK_CS};
use arena_core::codec::{
    CreateRec, JournalRec, MoveRec, Outcome, RecoverError, SnapshotRec, Status,
};
use bytes::Bytes;

/// One socket: slot index in the connection registry plus the slot's generation, so a reused
/// slot never receives frames meant for its previous socket.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct ConnRef {
    pub idx: u32,
    pub generation: u32,
}

/// A game inside one shard. The socket caches it; `generation` makes a handle to an evicted game (or
/// a reused slot) harmless: the shard answers `err gone` and changes nothing.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct GameHandle {
    pub shard: u16,
    pub key: u32,
    pub generation: u32,
    /// The game's id, so a command for an evicted game is answered `err gone` with its `g`.
    pub game_id: u64,
}

fn mix64(mut x: u64) -> u64 {
    x = x.wrapping_add(0x9E37_79B9_7F4A_7C15);
    x = (x ^ (x >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
    x = (x ^ (x >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
    x ^ (x >> 31)
}

/// The shard that owns `game_id` among `shards` shards. Deterministic and stable across
/// restarts (a recovered game lands in the same shard).
pub fn shard_of(game_id: u64, shards: u32) -> u32 {
    let shards = u64::from(shards.max(1));
    u32::try_from(mix64(game_id) % shards).unwrap_or(0)
}

/// A UCI move as sent by a client: 4 or 5 ASCII bytes, syntax checked later by the rules.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct UciBuf {
    len: u8,
    bytes: [u8; 5],
}

impl UciBuf {
    /// `None` unless `text` is 4 or 5 ASCII characters.
    pub fn new(text: &str) -> Option<Self> {
        let raw = text.as_bytes();
        if !(4..=5).contains(&raw.len()) || !raw.is_ascii() {
            return None;
        }
        let mut bytes = [0u8; 5];
        bytes[..raw.len()].copy_from_slice(raw);
        Some(Self {
            len: u8::try_from(raw.len()).ok()?,
            bytes,
        })
    }

    pub fn as_str(&self) -> &str {
        std::str::from_utf8(&self.bytes[..usize::from(self.len)]).unwrap_or("")
    }
}

/// A move as given by the socket layer.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum MoveSpec {
    /// Packed `u16` ([`arena_core::game`] layout).
    Packed(u16),
    Uci(UciBuf),
}

/// A player's move, stamped by the socket at receive time.
#[derive(Clone, Copy, Debug)]
pub struct MoveIn {
    pub conn: ConnRef,
    pub game: GameHandle,
    pub mv: MoveSpec,
    /// Monotonic centiseconds when the socket read the frame.
    pub recv_cs: u64,
    /// The client's lag claim in centiseconds.
    pub lag_claim_cs: Option<u32>,
    pub server_rtt_cs: Option<u32>,
    /// The `v` the client last saw; a mismatch is refused with `err stale` plus a `full`.
    pub expected_v: Option<u32>,
}

/// Commands that need only the game and the acting player.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Action {
    Resign,
    DrawOffer,
    DrawAccept,
    DrawDecline,
    ClaimDraw,
    Abort,
    /// Claim that the opponent's time ran out; the server verifies.
    Flag,
    /// Claim a win because the opponent stayed away for the abandon window.
    ClaimAbandon,
}

/// A player of a new or recovered game.
#[derive(Clone, Debug)]
pub struct PlayerInit {
    pub name: Arc<str>,
    pub rating: i16,
    /// The socket the lobby knows the player by, if connected.
    pub conn: Option<ConnRef>,
}

/// `Input::CreateGame` payload. The header's `white` and `black` are the players' ids.
#[derive(Clone, Debug)]
pub struct CreateGame {
    pub header: CreateRec,
    pub white: PlayerInit,
    pub black: PlayerInit,
}

/// `Input::Recover` payload: the newest snapshot (or a header-only one built from `Create`)
/// plus the `Move` records after it. Players start disconnected.
#[derive(Clone, Debug)]
pub struct RecoverIn {
    pub snapshot: SnapshotRec,
    pub tail: Vec<MoveRec>,
    pub white: PlayerInit,
    pub black: PlayerInit,
}

/// Everything a shard can be asked to do. Time-stamped inputs carry their own receive stamp;
/// the rest use the `now_cs` of the step.
#[derive(Clone, Debug)]
pub enum Input {
    CreateGame(Box<CreateGame>),
    Move(MoveIn),
    Act {
        conn: ConnRef,
        game: GameHandle,
        action: Action,
    },
    /// Join a game by id as `user`'s socket: a player when `user` is one of the two players
    /// (it replaces that player's previous socket), a spectator otherwise. Answered with `full`
    /// (or `err capacity` when the game's watcher cap is reached).
    ///
    /// `guest` marks an unauthenticated watcher socket (`/watch`): `user` is ignored, it never
    /// becomes a player and takes a seat of [`ShardConfig::max_guests_per_game`] instead of
    /// [`ShardConfig::max_spectators`]. It may watch rated games only (`err private` otherwise),
    /// and a game this shard does not hold is answered `err gone` at once, never with
    /// [`Notice::SubMiss`]. Guests count in the `spec` of `full` and get exactly the frames a
    /// spectator gets.
    Subscribe {
        conn: ConnRef,
        game_id: u64,
        user: Option<u64>,
        guest: bool,
    },
    Unsubscribe {
        conn: ConnRef,
        game: GameHandle,
    },
    /// [`Input::Unsubscribe`] for a socket that no longer has the game's handle (its cache
    /// forgot it): the shard finds the game by id. A client can always leave a game.
    UnsubscribeId {
        conn: ConnRef,
        game_id: u64,
    },
    /// The client saw a gap in `v`: always answered with `full`.
    Resync {
        conn: ConnRef,
        game: GameHandle,
        v: u32,
    },
    /// The socket closed or stopped answering heartbeats: presence off in every game.
    ConnGone {
        conn: ConnRef,
    },
    /// The same socket is alive again (a presence flicker, not a new socket).
    ConnBack {
        conn: ConnRef,
    },
    /// The timer fired. The caller steps every already queued input first.
    Tick,
    Recover(Box<RecoverIn>),
    /// `count` [`Input::Recover`]s follow. Until each of them has produced an outcome
    /// ([`Notice::Recovered`], [`Notice::RecoverRefused`] or [`Notice::RecoverFailed`]) a
    /// snapshot pass is deferred. Counts add up; send the exact number, or rotation stops.
    ExpectRecoveries {
        count: u32,
    },
    /// Refuse new games and tell every connected client to reconnect after `after_ms`.
    Drain {
        after_ms: u32,
    },
    /// Drain, then snapshot every live game; the runner stops afterwards.
    Shutdown,
    /// One step of a snapshot pass (journal rotation, module docs): snapshot up to `limit` live
    /// games after the pass cursor. `begin` starts a new pass at slot 0.
    Snapshot {
        limit: u32,
        begin: bool,
    },
}

/// A span of [`Effects::conns`].
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Recipients {
    pub start: u32,
    pub len: u32,
}

/// One encoded frame for a set of sockets.
#[derive(Clone, Debug)]
pub struct Frame {
    pub to: Recipients,
    pub bytes: Bytes,
    /// Release only once the shard's journal high-water mark `>= gate` is committed.
    pub gate: Option<u64>,
}

/// Why a game was not created or recovered.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Refusal {
    Draining,
    Duplicate,
    Capacity,
    BadId,
}

/// Facts for the caller (lobby, connection layer), not frames.
#[derive(Clone, Debug)]
pub enum Notice {
    Created {
        game_id: u64,
        handle: GameHandle,
    },
    CreateRefused {
        game_id: u64,
        why: Refusal,
    },
    Recovered {
        game_id: u64,
        handle: GameHandle,
    },
    RecoverRefused {
        game_id: u64,
        why: Refusal,
    },
    RecoverFailed {
        game_id: u64,
        error: RecoverError,
    },
    /// `conn` may cache `handle` for the game.
    Bound {
        conn: ConnRef,
        game_id: u64,
        handle: GameHandle,
    },
    /// The finished game left memory; its handle is dead.
    Evicted {
        game_id: u64,
        handle: GameHandle,
    },
    /// A `sub` of a logged-in socket named a game this shard does not hold (never created, or
    /// finished and evicted) and [`ShardConfig::sub_miss_notice`] is set: the shard sent nothing, whoever handles the
    /// notice answers `conn` (the archive answer task: `end` with `arch`, else `err gone`).
    SubMiss {
        conn: ConnRef,
        game_id: u64,
    },
    /// A `sub` was answered `err` (`gone`, `private`, `capacity`): `conn` holds no seat in the
    /// game, so its subscription slot is free again.
    SubRefused {
        conn: ConnRef,
        game_id: u64,
    },
    /// The game's `End` record is committed (or quarantined, D-31): its two players are free for
    /// another game and may rematch. Always travels as a [`GatedNotice`] on the `End` record,
    /// never directly, so no new game of either player (pairing, challenge or rematch) can put
    /// its `Create` into the journal before this game's `End`: a crash between the two would
    /// recover two live games for one user (D-59).
    EndDurable {
        game_id: u64,
        white: u64,
        black: u64,
        initial_cs: u32,
        increment_cs: u32,
        rated: bool,
    },
}

/// A notice that waits for the journal like [`Frame::gate`] does: the runner passes it on once
/// the shard's committed mark `>= mark`.
#[derive(Clone, Debug)]
pub struct GatedNotice {
    pub mark: u64,
    pub notice: Notice,
}

/// Everything the game-end transaction of the writer needs. It travels with the batch that
/// holds the game's `End` journal record and is written in the same transaction; the writer
/// does not add another `End`.
#[derive(Clone, Debug)]
pub struct Ended {
    pub header: CreateRec,
    pub status: Status,
    pub outcome: Outcome,
    pub end_ms: u64,
    pub moves: Vec<u16>,
    /// Clock after each move in centiseconds, same length as `moves`.
    pub clk_cs: Vec<u32>,
    /// Rating hints given at creation, `[white, black]`; they seed brand-new users only.
    pub rating_hints: [i16; 2],
    /// Display names `[white, black]` of a game created with names (from the lobby). `None`
    /// for a recovered game: the journal carries no names (D-36), and the archive must not
    /// overwrite a stored name with the user-id placeholder.
    pub names: Option<[Arc<str>; 2]>,
}

/// One live game as `GET /api/v1/live/games` and `/pub/v1/live` list it. A shard republishes its
/// rows at most once a second (`Shared::live`).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LiveRow {
    pub id: u64,
    pub white: u64,
    pub black: u64,
    /// Display names; a recovered game shows the user ids (D-36).
    pub white_name: Arc<str>,
    pub black_name: Arc<str>,
    /// Ratings the game was created (or recovered) with.
    pub white_rating: i16,
    pub black_rating: i16,
    pub initial_cs: u32,
    pub increment_cs: u32,
    pub rated: bool,
    pub ply: u32,
    /// Wall clock of the last move (of the creation while there is none), Unix ms.
    pub last_move_unix_ms: u64,
}

/// Counter deltas of a step (or running totals when summed); u64 so totals never wrap.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Metrics {
    pub moves: u64,
    pub games_created: u64,
    pub games_recovered: u64,
    pub games_ended: u64,
    pub flags: u64,
    pub resyncs: u64,
    /// Sum over resyncs of how many events the client was behind.
    pub resync_gap_events: u64,
    pub err_frames: u64,
    pub stale_handles: u64,
    pub frames: u64,
    pub timers_fired: u64,
    pub heap_compactions: u64,
    pub panics: u64,
    pub spectator_refused: u64,
    /// Guest `sub`s refused at [`ShardConfig::max_guests_per_game`].
    pub guests_refused: u64,
    /// Games that could not be recovered and were ended as aborted (archived, unrated).
    pub games_recover_aborted: u64,
}

impl Metrics {
    pub fn add(&mut self, o: &Metrics) {
        self.moves += o.moves;
        self.games_created += o.games_created;
        self.games_recovered += o.games_recovered;
        self.games_ended += o.games_ended;
        self.flags += o.flags;
        self.resyncs += o.resyncs;
        self.resync_gap_events += o.resync_gap_events;
        self.err_frames += o.err_frames;
        self.stale_handles += o.stale_handles;
        self.frames += o.frames;
        self.timers_fired += o.timers_fired;
        self.heap_compactions += o.heap_compactions;
        self.panics += o.panics;
        self.spectator_refused += o.spectator_refused;
        self.guests_refused += o.guests_refused;
        self.games_recover_aborted += o.games_recover_aborted;
    }
}

/// What a step (or a batch of steps) produced. Reuse one value across steps: effects append,
/// [`Effects::clear`] resets the buffers and keeps their capacity.
#[derive(Debug, Default)]
pub struct Effects {
    pub frames: Vec<Frame>,
    /// Arena of recipients: a [`Frame`] indexes a span of it.
    pub conns: Vec<ConnRef>,
    /// Journal records in order. Their count is the shard's journal sequence (see
    /// [`Frame::gate`]).
    pub journal: Vec<JournalRec>,
    pub ended: Vec<Ended>,
    pub notices: Vec<Notice>,
    pub gated_notices: Vec<GatedNotice>,
    /// Absolute centisecond of the next timer, `None` when nothing is armed.
    pub next_wake: Option<u64>,
    pub metrics: Metrics,
    /// The shard has snapshotted everything and wants to stop.
    pub shutdown: bool,
    /// Progress of the last [`Input::Snapshot`] of the step.
    pub snapshot: Option<SnapshotProgress>,
}

/// State of a snapshot pass after an [`Input::Snapshot`] step.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct SnapshotProgress {
    /// Counts `begin`s; the driver matches progress to the pass it started.
    pub pass: u64,
    /// Every live game was snapshotted: no later step of this pass emits a record.
    pub wrapped: bool,
    /// Journal sequence at the end of the pass; the pass is durable when the writer's
    /// committed mark reaches it. Before `wrapped` it is the current sequence.
    pub seq_mark: u64,
    /// A game whose snapshot could not be captured: the pass failed, it does not wrap and
    /// is never confirmed. The driver aborts the rotation and starts again with `begin`.
    pub failed: Option<u64>,
    /// Recoveries are still pending (`Input::ExpectRecoveries`): the step did nothing. Repeat
    /// it once `Shared::recoveries_pending` is zero.
    pub deferred: bool,
}

impl Effects {
    pub fn clear(&mut self) {
        self.frames.clear();
        self.conns.clear();
        self.journal.clear();
        self.ended.clear();
        self.notices.clear();
        self.gated_notices.clear();
        self.metrics = Metrics::default();
        self.shutdown = false;
        self.snapshot = None;
    }

    pub fn targets(&self, to: Recipients) -> &[ConnRef] {
        let start = to.start as usize;
        &self.conns[start..start + to.len as usize]
    }
}

/// Tunables of a shard. Defaults suit the 6 vCPU reference box.
#[derive(Clone, Debug)]
pub struct ShardConfig {
    /// Index of this shard, put into every handle.
    pub shard: u16,
    /// Most live (plus not yet evicted) games; further creates are refused.
    pub max_games: usize,
    /// Most logged-in spectators per game (the S3 scenario with 10k watchers raises it).
    pub max_spectators: usize,
    /// Most guest watchers per game, a seat count of its own (`spectate.max_guests_per_game`).
    pub max_guests_per_game: usize,
    /// A finished game stays this long for late `full` and spectators.
    pub evict_after_cs: u64,
    /// How long a recovered game waits for the side to move before its clock resumes.
    pub recovery_pause_cs: u64,
    /// Added to the flag deadline when arming the flag timer; see
    /// [`arena_core::clock::FLAG_DRAIN_SLACK_CS`].
    pub flag_slack_cs: u64,
    /// Wall-clock milliseconds at monotonic zero, to turn centiseconds into `ts`/`recv_ms`.
    pub wall_base_ms: u64,
    /// A `sub` for a game the shard does not hold emits [`Notice::SubMiss`] instead of
    /// answering `err gone`: the archive may know the result.
    pub sub_miss_notice: bool,
    /// Test hook: the next `finish` of this game panics right after its `End` record.
    #[cfg(test)]
    pub(crate) panic_after_end_of: std::cell::Cell<Option<u64>>,
}

impl Default for ShardConfig {
    fn default() -> Self {
        Self {
            shard: 0,
            max_games: 100_000,
            max_spectators: 200,
            max_guests_per_game: 2_000,
            evict_after_cs: 6_000,
            recovery_pause_cs: 3_000,
            flag_slack_cs: FLAG_DRAIN_SLACK_CS,
            wall_base_ms: 0,
            sub_miss_notice: false,
            #[cfg(test)]
            panic_after_end_of: std::cell::Cell::new(None),
        }
    }
}

/// Window in which each side must make its first move (counted from creation, before the
/// `start` frame is released: writer lag eats into it, and shedding on `journal_age` bounds
/// that) before the game is dropped as
/// `noStart`, by estimated duration (`initial + 40 * inc`): under 8 min (bullet, blitz) 30 s,
/// under 25 min (rapid) 60 s, classical 180 s.
pub fn first_move_window_cs(config: &ClockConfig) -> u64 {
    match config.estimated_duration_secs() {
        0..480 => 3_000,
        480..1500 => 6_000,
        _ => 18_000,
    }
}

/// How long a player must be away before the opponent may claim the win, by estimated
/// duration: under 3 min (bullet) 10 s, under 8 min (blitz) 20 s, under 25 min (rapid) 40 s,
/// classical 60 s.
pub fn abandon_window_cs(config: &ClockConfig) -> u64 {
    match config.estimated_duration_secs() {
        0..180 => 1_000,
        180..480 => 2_000,
        480..1500 => 4_000,
        _ => 6_000,
    }
}
