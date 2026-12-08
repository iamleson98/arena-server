//! The pure shard state machine (`docs/ARCHITECTURE.md` section 2 and 5).
//!
//! [`ShardCore::step`] takes the current monotonic time in centiseconds and one [`Input`] and
//! returns [`Effects`]: frames to send, journal records to append, game-end records, notices and
//! the next wake-up. It performs no I/O, reads no clock, spawns nothing and never awaits, so a
//! deterministic simulation can drive it (`tests/sim.rs`).
//!
//! # Rules of the road
//!
//! - **Order of a move.** Membership, game over, stale `v`, turn, legality (rules layer), then
//!   [`Clock::on_move`], then [`Game::apply`]. An illegal or out-of-turn move never touches the
//!   clock. A move that `on_move` flags (out of time even with lag compensation) is **not**
//!   applied: the game ends `outoftime`, nothing is journaled for it.
//! - **Flag fairness.** The flag timer is armed at `flag_deadline_cs() + flag_slack_cs`. The
//!   caller steps every input already queued before it steps [`Input::Tick`]; a move stamped at
//!   or before the deadline that is in that queue is therefore processed first (and may still
//!   flag itself). A move that reaches the shard after the timer lost the race; the slack is
//!   what bounds that window.
//! - **Journal sequence.** Every record in `Effects::journal` increments `ShardCore::journal_seq`
//!   by one; a gated frame carries the sequence of the record it must wait for.
//! - **Panics.** A panic inside a step is caught; the game being handled is aborted (status
//!   `aborted`, journaled, `Ended` emitted) and counted in `Metrics::panics`.
//!
//! # Allocation on the move path
//!
//! Per accepted move the core allocates: the `Vec<Event>` and the SAN `String` inside
//! [`Game::apply`] (rules layer), one amortised `clk_cs`/heap push, and **one exact-size
//! `Bytes` per frame**. Frames are encoded into a reused scratch `BytesMut` and copied out with
//! `Bytes::copy_from_slice`; every recipient then shares that allocation through its refcount.
//! (Freezing a split-off part of one big reserved block would share the block instead, and a
//! slow socket holding about 128 queued frames would pin 128 whole blocks: 2 MiB.) The core
//! formats nothing (numbers are written by hand into the scratch buffer) and reuses `Effects`
//! when the caller passes the same value to [`ShardCore::step_into`]. A counting allocator
//! needs `unsafe`, which the workspace forbids, so no allocation count is measured; the
//! micro-benchmark `tests/bench_move.rs` measures time per move instead, and a test checks
//! that a frame pins exactly its own bytes.

use std::cmp::Reverse;
use std::collections::{BinaryHeap, HashMap, HashSet};
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::sync::Arc;

use arena_core::clock::{Clock, ClockConfig, ClockError};
use arena_core::codec::{self, EndRec, JournalRec, MoveRec, SnapshotRec};
use arena_core::game::{
    self, Cmd, Color, Event, Game, GameError, GameResult, MoveError, Reason, Status as GStatus,
};
use arena_core::ids::GameId;
use bytes::{Bytes, BytesMut};
use slab::Slab;

use super::types::{
    Action, ConnRef, CreateGame, Effects, Ended, Frame, GameHandle, GatedNotice, Input, LiveRow,
    MoveIn, MoveSpec, Notice, PlayerInit, Recipients, RecoverIn, Refusal, ShardConfig,
    SnapshotProgress, abandon_window_cs, first_move_window_cs,
};
use crate::wire::{self, ErrCode, FullView, PlayerView};

const T_FLAG: usize = 0;
const T_FIRST: usize = 1;
/// `T_ABANDON + colour index`.
const T_ABANDON: usize = 2;
const T_RECOVERY: usize = 4;
const T_EVICT: usize = 5;
/// The cached `full` is too old to serve: drop it (a frame is up to ~90 KB per game).
const T_FULL: usize = 6;
const T_COUNT: usize = 7;
/// An unarmed timer.
const NONE: u64 = u64::MAX;

/// A cached `full` is served for at most this long (its `spec` may lag by as much); any change
/// of what the frame shows makes it stale at once (see [`FullKey`]).
const FULL_CACHE_CS: u64 = 100;

/// A scratch buffer that grew past this (a `full` of a long game is up to about 90 KB) is
/// released after the frame, so no shard keeps 128 KiB for the rare big frame.
const SCRATCH_KEEP: usize = 16 * 1024;

fn ci(color: Color) -> usize {
    match color {
        Color::White => 0,
        Color::Black => 1,
    }
}

fn color_at(i: usize) -> Color {
    if i == 0 { Color::White } else { Color::Black }
}

fn cs_u32(value: i32) -> u32 {
    u32::try_from(value).unwrap_or(0)
}

fn to_key(slot: usize) -> u32 {
    u32::try_from(slot).unwrap_or(u32::MAX)
}

fn err_of_move(e: MoveError) -> ErrCode {
    match e {
        MoveError::Illegal => ErrCode::Illegal,
        MoveError::Malformed | MoveError::BadUci => ErrCode::BadMove,
    }
}

fn err_of_game(e: GameError) -> ErrCode {
    match e {
        GameError::GameOver => ErrCode::Over,
        GameError::NotYourTurn => ErrCode::Turn,
        GameError::Move(m) => err_of_move(m),
        GameError::OfferTooEarly | GameError::TooEarly => ErrCode::TooEarly,
        GameError::OfferPending => ErrCode::OfferPending,
        GameError::NoOffer => ErrCode::NoOffer,
        GameError::NotAbortable => ErrCode::NotAbortable,
        GameError::NotClaimable => ErrCode::NoClaim,
        GameError::OfferCooldown => ErrCode::Cooldown,
    }
}

struct Player {
    id: u64,
    name: Arc<str>,
    rating: i16,
    conn: Option<ConnRef>,
    /// The socket that went away (`ConnGone`) and may come back (`ConnBack`).
    away: Option<ConnRef>,
    /// Set exactly while `conn` is `None`.
    gone_since: Option<u64>,
}

impl Player {
    fn new(id: u64, init: PlayerInit, now: u64) -> Self {
        Self {
            id,
            name: init.name,
            rating: init.rating,
            gone_since: init.conn.is_none().then_some(now),
            conn: init.conn,
            away: None,
        }
    }
}

/// The watchers of a game: logged-in spectators and guests (`/watch`), each list with its own
/// cap. Both get the same frames.
struct Spectators {
    conns: Vec<ConnRef>,
    guests: Vec<ConnRef>,
}

impl Spectators {
    fn len(&self) -> usize {
        self.conns.len() + self.guests.len()
    }
}

/// Everything a `full` shows apart from `spec` and `ts`, with the clocks taken at the instant the
/// frame was made. A cached `full` is served only while the game still yields the same key for
/// that instant: a move, offer, presence change, clock pause or resume, or end changes it.
#[derive(Clone, Copy, PartialEq, Eq)]
struct FullKey {
    v: u32,
    online: [bool; 2],
    clocks_cs: [u32; 2],
    run: Option<Color>,
    offer: Option<Color>,
    forced: bool,
    end_gate: Option<u64>,
}

/// The encoded `full` of a game, shared by every socket that joins while it is fresh, so a join
/// storm costs one encode per second and change.
struct FullCache {
    made_cs: u64,
    key: FullKey,
    bytes: Bytes,
}

struct GameEntry {
    generation: u32,
    gid: [u8; 8],
    header: codec::CreateRec,
    game: Game,
    clock: Clock,
    /// Clock after each move, same length as the game's moves.
    clk_cs: Vec<u32>,
    players: [Player; 2],
    /// The players' names came from the lobby; a recovered game knows only user ids (D-36).
    named: bool,
    spectators: Option<Box<Spectators>>,
    full_cache: Option<FullCache>,
    timers: [u64; T_COUNT],
    /// The deadline of the live heap entry for this game (`NONE` when none).
    armed: u64,
    finished: bool,
    /// The game was ended by the shard outside the rules (panic abort).
    forced: bool,
    /// Events the shard added to `v` outside [`Game`] (forced end, recovered end).
    v_extra: u32,
    /// `v` of the last move event; a client `v` below it is stale (offers do not count).
    last_move_v: u32,
    /// Journal mark of the `End` record: frames that reveal the result wait for it.
    end_gate: Option<u64>,
    /// Journal mark of the `Create` record (`0` for a recovered game, whose `Create` is durable
    /// already): the live listing shows a game only once the writer committed it.
    create_mark: u64,
    /// Shard time of the last move, of the creation while there is none.
    last_move_cs: u64,
    /// The shard drains: no deadline of this game fires (only the eviction of a finished one)
    /// and a paused clock stays paused. The game is whatever the journal holds.
    frozen: bool,
}

/// Mutable context of one step: where frames, journal records and counters go.
struct Out<'a> {
    buf: &'a mut BytesMut,
    fx: &'a mut Effects,
    seq: &'a mut u64,
    cfg: &'a ShardConfig,
}

impl Out<'_> {
    fn wall(&self, cs: u64) -> u64 {
        self.cfg.wall_base_ms.saturating_add(cs.saturating_mul(10))
    }

    fn journal(&mut self, rec: JournalRec) -> u64 {
        *self.seq += 1;
        self.fx.journal.push(rec);
        *self.seq
    }

    /// The frame in the scratch buffer as one exact allocation (shared by its recipients); the
    /// scratch is reused.
    fn take_frame(&mut self) -> Bytes {
        let bytes = Bytes::copy_from_slice(&self.buf[..]);
        self.buf.clear();
        if self.buf.capacity() > SCRATCH_KEEP {
            *self.buf = BytesMut::new();
        }
        bytes
    }

    fn finish_frame(&mut self, start: usize, gate: Option<u64>) {
        if self.fx.conns.len() == start {
            self.buf.clear();
            return;
        }
        let bytes = self.take_frame();
        self.push_frame(start, bytes, gate);
    }

    fn push_frame(&mut self, start: usize, bytes: Bytes, gate: Option<u64>) {
        let len = self.fx.conns.len() - start;
        self.fx.frames.push(Frame {
            to: Recipients {
                start: to_key(start),
                len: to_key(len),
            },
            bytes,
            gate,
        });
        self.fx.metrics.frames += 1;
    }

    fn send_conn(&mut self, conn: ConnRef, gate: Option<u64>) {
        let start = self.fx.conns.len();
        self.fx.conns.push(conn);
        self.finish_frame(start, gate);
    }

    fn send_bytes(&mut self, conn: ConnRef, bytes: Bytes, gate: Option<u64>) {
        let start = self.fx.conns.len();
        self.fx.conns.push(conn);
        self.push_frame(start, bytes, gate);
    }

    fn send_audience(&mut self, e: &GameEntry, gate: Option<u64>) {
        let start = self.fx.conns.len();
        e.audience(&mut self.fx.conns);
        self.finish_frame(start, gate);
    }

    fn err(&mut self, conn: ConnRef, gid: Option<&[u8; 8]>, code: ErrCode) {
        wire::write_err(self.buf, gid, code);
        self.send_conn(conn, None);
        self.fx.metrics.err_frames += 1;
    }
}

impl GameEntry {
    fn v(&self) -> u32 {
        self.game.v().saturating_add(self.v_extra)
    }

    fn window(&self) -> u64 {
        abandon_window_cs(self.clock.config())
    }

    fn audience(&self, out: &mut Vec<ConnRef>) {
        out.extend(self.players.iter().filter_map(|p| p.conn));
        if let Some(s) = &self.spectators {
            out.extend_from_slice(&s.conns);
            out.extend_from_slice(&s.guests);
        }
    }

    fn has_audience(&self) -> bool {
        self.players.iter().any(|p| p.conn.is_some()) || self.watchers() > 0
    }

    /// Spectators and guests: the `spec` of `full`.
    fn watchers(&self) -> usize {
        self.spectators.as_ref().map_or(0, |s| s.len())
    }

    fn guests(&self) -> usize {
        self.spectators.as_ref().map_or(0, |s| s.guests.len())
    }

    fn color_of(&self, conn: ConnRef) -> Option<Color> {
        (0..2)
            .find(|&i| self.players[i].conn == Some(conn))
            .map(color_at)
    }

    fn is_spectator(&self, conn: ConnRef) -> bool {
        self.spectators
            .as_ref()
            .is_some_and(|s| s.conns.contains(&conn) || s.guests.contains(&conn))
    }

    fn is_member(&self, conn: ConnRef) -> bool {
        self.color_of(conn).is_some() || self.is_spectator(conn)
    }

    /// Seats `conn` as a logged-in spectator (`guest == false`) or a guest, each list under its
    /// own cap; false when that list is full.
    fn add_watcher(&mut self, conn: ConnRef, guest: bool, cap: usize) -> bool {
        let lists = self.spectators.get_or_insert_with(|| {
            Box::new(Spectators {
                conns: Vec::new(),
                guests: Vec::new(),
            })
        });
        let list = if guest {
            &mut lists.guests
        } else {
            &mut lists.conns
        };
        if list.len() >= cap {
            return false;
        }
        list.push(conn);
        true
    }

    fn add_spectator(&mut self, conn: ConnRef, cap: usize) -> bool {
        self.add_watcher(conn, false, cap)
    }

    /// Removes a spectator or a guest; false when `conn` was neither.
    fn remove_spectator(&mut self, conn: ConnRef) -> bool {
        let Some(lists) = self.spectators.as_mut() else {
            return false;
        };
        for list in [&mut lists.conns, &mut lists.guests] {
            if let Some(at) = list.iter().position(|&c| c == conn) {
                list.swap_remove(at);
                return true;
            }
        }
        false
    }

    /// Every socket the game knows, for index cleanup.
    fn all_conns(&self) -> Vec<ConnRef> {
        let mut all: Vec<ConnRef> = self
            .players
            .iter()
            .flat_map(|p| [p.conn, p.away])
            .flatten()
            .collect();
        if let Some(s) = &self.spectators {
            all.extend_from_slice(&s.conns);
            all.extend_from_slice(&s.guests);
        }
        all
    }

    fn min_timer(&self) -> u64 {
        if self.frozen {
            return self.timers[T_EVICT].min(self.timers[T_FULL]);
        }
        self.timers.iter().copied().min().unwrap_or(NONE)
    }

    fn rem(&self, color: Color) -> u32 {
        cs_u32(self.clock.remaining(color))
    }

    /// Seconds until the present side may claim abandonment, while exactly one side is away.
    fn claim_secs(&self, now: u64) -> Option<u32> {
        if self.finished || self.game.ply() < 2 || self.clock.running().is_none() {
            return None;
        }
        let away = |i: usize| self.players[i].conn.is_none();
        let side = match (away(0), away(1)) {
            (true, false) => 0,
            (false, true) => 1,
            _ => return None,
        };
        let since = self.players[side].gone_since?;
        let at = since.saturating_add(self.window());
        Some(u32::try_from(at.saturating_sub(now).div_ceil(100)).unwrap_or(u32::MAX))
    }

    fn presence(&self, out: &mut Out<'_>, now: u64) {
        if self.finished || !self.has_audience() {
            return;
        }
        wire::write_presence(
            out.buf,
            &self.gid,
            self.players[0].conn.is_some(),
            self.players[1].conn.is_some(),
            self.claim_secs(now),
        );
        out.send_audience(self, None);
    }

    /// What a `full` made at `at_cs` shows of the current state (see [`FullKey`]).
    fn full_key(&self, at_cs: u64) -> FullKey {
        FullKey {
            v: self.v(),
            online: [
                self.players[0].conn.is_some(),
                self.players[1].conn.is_some(),
            ],
            clocks_cs: [
                cs_u32(self.clock.remaining_at(Color::White, at_cs)),
                cs_u32(self.clock.remaining_at(Color::Black, at_cs)),
            ],
            run: self.clock.running(),
            offer: self.game.draw_offer(),
            forced: self.forced,
            end_gate: self.end_gate,
        }
    }

    /// The cached `full`, if it is younger than [`FULL_CACHE_CS`] at `now` and the game still
    /// shows what it showed when the frame was made.
    fn cached_full(&self, now: u64) -> Option<&FullCache> {
        self.full_cache.as_ref().filter(|c| {
            now >= c.made_cs && now - c.made_cs < FULL_CACHE_CS && c.key == self.full_key(c.made_cs)
        })
    }

    /// Sends `full` to `conn`: the cached frame while it is fresh, else a new one that is
    /// cached until [`T_FULL`] drops it (the caller rearms). Its clocks are exact at its `ts`.
    fn full_to(&mut self, out: &mut Out<'_>, conn: ConnRef, now: u64) {
        let bytes = match self.cached_full(now) {
            Some(cache) => cache.bytes.clone(),
            None => {
                self.full_cache = None;
                self.write_full(out.buf, now, out.wall(now), to_key(self.watchers()));
                let bytes = out.take_frame();
                self.full_cache = Some(FullCache {
                    made_cs: now,
                    key: self.full_key(now),
                    bytes: bytes.clone(),
                });
                self.timers[T_FULL] = now.saturating_add(FULL_CACHE_CS);
                bytes
            }
        };
        out.send_bytes(conn, bytes, self.end_gate);
    }

    fn write_full(&self, buf: &mut BytesMut, now: u64, ts_ms: u64, spectators: u32) {
        let (status, result) = if self.forced {
            ("aborted", "*")
        } else {
            match self.game.status() {
                GStatus::Started => ("started", "*"),
                GStatus::Ended(reason) => (reason.as_str(), self.game.result().as_str()),
            }
        };
        let player = |i: usize| PlayerView {
            name: &self.players[i].name,
            rating: self.players[i].rating,
            online: self.players[i].conn.is_some(),
        };
        wire::write_full(
            buf,
            &FullView {
                gid: &self.gid,
                v: self.v(),
                rated: self.header.rated,
                white: player(0),
                black: player(1),
                moves: self.game.moves(),
                white_cs: cs_u32(self.clock.remaining_at(Color::White, now)),
                black_cs: cs_u32(self.clock.remaining_at(Color::Black, now)),
                initial_cs: self.header.initial_cs,
                increment_cs: self.header.increment_cs,
                run: self.clock.running(),
                ts_ms,
                status,
                result,
                offer: self.game.draw_offer(),
                spectators,
            },
        );
    }

    /// Takes the player's socket away. `keep_away` remembers it for `ConnBack`.
    fn detach(&mut self, i: usize, keep_away: bool, now: u64) {
        let window = self.window();
        let live = self.game.ply() >= 2 && !self.finished && self.clock.running().is_some();
        let p = &mut self.players[i];
        p.away = if keep_away { p.conn } else { None };
        p.conn = None;
        p.gone_since = Some(now);
        if live {
            self.timers[T_ABANDON + i] = now.saturating_add(window);
        }
    }

    /// Puts `conn` in as player `i`. Returns the previous `(conn, away)` of that player.
    fn attach(&mut self, i: usize, conn: ConnRef) -> (Option<ConnRef>, Option<ConnRef>) {
        let p = &mut self.players[i];
        let old = (p.conn.replace(conn), p.away.take());
        p.gone_since = None;
        self.timers[T_ABANDON + i] = NONE;
        old
    }

    fn arm_flag(&mut self, cfg: &ShardConfig) {
        self.timers[T_FLAG] = self
            .clock
            .flag_deadline_cs()
            .map_or(NONE, |d| d.saturating_add(cfg.flag_slack_cs));
    }

    /// Timers that depend on the number of plies, after a move stamped `stamp`.
    fn arm_after_move(&mut self, cfg: &ShardConfig, now: u64, stamp: u64) {
        if self.finished {
            return;
        }
        match self.game.ply() {
            0 => {}
            1 => {
                self.timers[T_FIRST] =
                    stamp.saturating_add(first_move_window_cs(self.clock.config()));
            }
            ply => {
                self.timers[T_FIRST] = NONE;
                if ply == 2 {
                    for i in 0..2 {
                        if let Some(since) = self.players[i].gone_since {
                            self.timers[T_ABANDON + i] =
                                since.saturating_add(self.window()).max(now);
                        }
                    }
                }
            }
        }
        self.arm_flag(cfg);
    }

    /// Resumes a paused (recovered) clock; returns whether it started running.
    fn resume_clock(&mut self, out: &mut Out<'_>, now: u64) {
        if self.finished || self.frozen || self.clock.running().is_some() || self.game.ply() < 2 {
            return;
        }
        self.clock.resume(now);
        if self.clock.running().is_none() {
            return;
        }
        self.timers[T_RECOVERY] = NONE;
        self.arm_flag(out.cfg);
        // Abandonment is measured in running time only: windows start now.
        let window = self.window();
        for i in 0..2 {
            if self.players[i].conn.is_none() {
                self.players[i].gone_since = Some(now);
                self.timers[T_ABANDON + i] = now.saturating_add(window);
            }
        }
        if self.has_audience() {
            wire::write_clock(
                out.buf,
                &self.gid,
                cs_u32(self.clock.remaining_at(Color::White, now)),
                cs_u32(self.clock.remaining_at(Color::Black, now)),
                self.clock.running(),
                out.wall(now),
            );
            out.send_audience(self, None);
        }
    }

    fn apply(&mut self, cmd: Cmd) -> Result<(Vec<Event>, Option<Color>), ErrCode> {
        let prev_offer = self.game.draw_offer();
        let events = self.game.apply(cmd).map_err(err_of_game)?;
        Ok((events, prev_offer))
    }

    /// Journals and broadcasts the events of one command. `stamp` is the receive stamp of a
    /// move (the clock stops there when the move ends the game), `now` the step time.
    fn publish(
        &mut self,
        out: &mut Out<'_>,
        now: u64,
        stamp: u64,
        events: Vec<Event>,
        prev_offer: Option<Color>,
    ) {
        let count = u32::try_from(events.len()).unwrap_or(u32::MAX);
        let first = self.v().saturating_sub(count).saturating_add(1);
        let mut offerer = prev_offer;
        for (i, event) in events.into_iter().enumerate() {
            let v = first.saturating_add(to_key(i));
            match event {
                Event::MoveMade { ply, packed, san } => {
                    let mover = if ply % 2 == 1 {
                        Color::White
                    } else {
                        Color::Black
                    };
                    let clk_after = self.rem(mover);
                    self.clk_cs.push(clk_after);
                    let recv_ms = out.wall(stamp);
                    out.journal(JournalRec::Move(MoveRec {
                        game_id: self.header.game_id,
                        ply,
                        packed_move: packed,
                        clk_after_cs: clk_after,
                        recv_ms,
                    }));
                    out.fx.metrics.moves += 1;
                    self.last_move_v = v;
                    self.last_move_cs = stamp;
                    if self.has_audience() {
                        wire::write_move(
                            out.buf,
                            &self.gid,
                            v,
                            packed,
                            &san,
                            self.rem(Color::White),
                            self.rem(Color::Black),
                            recv_ms,
                        );
                        out.send_audience(self, None);
                    }
                }
                Event::OfferChanged { offer } => {
                    let (by, on) = match offer {
                        Some(by) => (by, true),
                        None => (offerer.unwrap_or(Color::White), false),
                    };
                    offerer = offer;
                    if self.has_audience() {
                        wire::write_offer(out.buf, &self.gid, v, by, on);
                        out.send_audience(self, None);
                    }
                }
                Event::Ended { status, result } => {
                    let GStatus::Ended(reason) = status else {
                        continue;
                    };
                    self.finish(
                        out,
                        now,
                        stamp,
                        v,
                        reason.as_str(),
                        result,
                        status.into(),
                        result.into(),
                    );
                }
            }
        }
    }

    /// Ends the game: stops the clock at `stop_cs`, journals `End` with its gated
    /// `Notice::EndDurable`, broadcasts `end`, emits the writer's `Ended` record and schedules
    /// eviction.
    #[allow(clippy::too_many_arguments)]
    fn finish(
        &mut self,
        out: &mut Out<'_>,
        now: u64,
        stop_cs: u64,
        v: u32,
        reason: &str,
        result: GameResult,
        status: codec::Status,
        outcome: codec::Outcome,
    ) {
        self.clock.stop(stop_cs);
        let end_ms = out.wall(now);
        let mark = out.journal(JournalRec::End(EndRec {
            game_id: self.header.game_id,
            status,
            outcome,
            end_ms,
        }));
        // Players never see a result the journal could still lose.
        self.end_gate = Some(mark);
        // Queued with the record itself, before anything below can fail: the players are freed
        // by this record's commit even if the rest of this step panics (D-59).
        out.fx.gated_notices.push(GatedNotice {
            mark,
            notice: Notice::EndDurable {
                game_id: self.header.game_id,
                white: self.header.white,
                black: self.header.black,
                initial_cs: self.header.initial_cs,
                increment_cs: self.header.increment_cs,
                rated: self.header.rated,
            },
        });
        #[cfg(test)]
        if out.cfg.panic_after_end_of.get() == Some(self.header.game_id) {
            out.cfg.panic_after_end_of.set(None);
            panic!("injected test panic after the End record");
        }
        if self.has_audience() {
            wire::write_end(
                out.buf,
                &self.gid,
                v,
                reason,
                result.as_str(),
                self.rem(Color::White),
                self.rem(Color::Black),
            );
            out.send_audience(self, Some(mark));
        }
        self.finished = true;
        self.timers = [NONE; T_COUNT];
        self.timers[T_EVICT] = now.saturating_add(out.cfg.evict_after_cs);
        self.full_cache = None;
        out.fx.ended.push(Ended {
            header: self.header.clone(),
            status,
            outcome,
            end_ms,
            moves: self.game.moves().to_vec(),
            clk_cs: std::mem::take(&mut self.clk_cs),
            rating_hints: [self.players[0].rating, self.players[1].rating],
            names: self.named.then(|| {
                [
                    Arc::clone(&self.players[0].name),
                    Arc::clone(&self.players[1].name),
                ]
            }),
        });
        out.fx.metrics.games_ended += 1;
    }

    fn try_move(
        &mut self,
        out: &mut Out<'_>,
        now: u64,
        color: Color,
        m: &MoveIn,
    ) -> Result<(), ErrCode> {
        if self.finished {
            return Err(ErrCode::Over);
        }
        if m.expected_v
            .is_some_and(|v| v < self.last_move_v || v > self.v())
        {
            return Err(ErrCode::Stale);
        }
        if color != self.game.turn() {
            return Err(ErrCode::Turn);
        }
        let packed = match m.mv {
            MoveSpec::Packed(p) => {
                game::unpack_move(self.game.position(), p).map(|mv| game::pack_move(&mv))
            }
            MoveSpec::Uci(u) => game::parse_uci(self.game.position(), u.as_str()),
        }
        .map_err(err_of_move)?;
        let outcome = self
            .clock
            .on_move(color, m.recv_cs, m.lag_claim_cs, m.server_rtt_cs)
            .map_err(|e| match e {
                ClockError::Paused => ErrCode::Paused,
                ClockError::Stopped => ErrCode::Over,
                ClockError::WrongTurn => ErrCode::Turn,
            })?;
        let cmd = if outcome.flagged {
            out.fx.metrics.flags += 1;
            Cmd::Flag { loser: color }
        } else {
            Cmd::Move { by: color, packed }
        };
        let (events, prev_offer) = self.apply(cmd)?;
        self.publish(out, now, m.recv_cs, events, prev_offer);
        if !outcome.flagged {
            self.arm_after_move(out.cfg, now, m.recv_cs);
        }
        Ok(())
    }

    fn act(
        &mut self,
        out: &mut Out<'_>,
        now: u64,
        color: Color,
        action: Action,
    ) -> Result<(), ErrCode> {
        if self.finished {
            return Err(ErrCode::Over);
        }
        let cmd = match action {
            Action::Resign => Cmd::Resign(color),
            Action::DrawOffer => Cmd::DrawOffer(color),
            Action::DrawAccept => Cmd::DrawAccept(color),
            Action::DrawDecline => Cmd::DrawDecline(color),
            Action::ClaimDraw => Cmd::ClaimDraw(color),
            Action::Abort => Cmd::Abort(color),
            Action::Flag => {
                let due = self
                    .clock
                    .flag_deadline_cs()
                    .is_some_and(|d| now >= d.saturating_add(out.cfg.flag_slack_cs));
                if self.clock.running() != Some(!color) || !due {
                    return Err(ErrCode::NotFlagged);
                }
                let loser = self.clock.flag(now).ok_or(ErrCode::NotFlagged)?;
                out.fx.metrics.flags += 1;
                Cmd::Flag { loser }
            }
            Action::ClaimAbandon => {
                if self.clock.running().is_none() && self.game.ply() >= 2 {
                    return Err(ErrCode::Paused);
                }
                let Some(since) = self.players[ci(!color)].gone_since else {
                    return Err(ErrCode::OpponentPresent);
                };
                if now < since.saturating_add(self.window()) {
                    return Err(ErrCode::ClaimEarly);
                }
                Cmd::Abandon { loser: !color }
            }
        };
        let (events, prev_offer) = self.apply(cmd)?;
        self.publish(out, now, now, events, prev_offer);
        Ok(())
    }

    /// Fires every timer due at `now`. Returns `true` when the game is to be evicted.
    fn fire(&mut self, out: &mut Out<'_>, now: u64) -> bool {
        if self.timers[T_EVICT] <= now {
            return true;
        }
        if self.timers[T_FULL] <= now {
            self.timers[T_FULL] = NONE;
            self.full_cache = None;
        }
        if self.finished || self.frozen {
            return false;
        }
        if self.timers[T_FLAG] <= now {
            self.timers[T_FLAG] = NONE;
            if let Some(loser) = self.clock.flag(now) {
                out.fx.metrics.flags += 1;
                if let Ok((events, prev)) = self.apply(Cmd::Flag { loser }) {
                    self.publish(out, now, now, events, prev);
                }
            } else {
                // Not out of time after all: never lose the flag timer.
                self.arm_flag(out.cfg);
            }
        }
        if !self.finished && self.timers[T_FIRST] <= now {
            self.timers[T_FIRST] = NONE;
            if let Ok((events, prev)) = self.apply(Cmd::NoStart) {
                self.publish(out, now, now, events, prev);
            }
        }
        for i in 0..2 {
            if !self.finished && self.timers[T_ABANDON + i] <= now {
                self.timers[T_ABANDON + i] = NONE;
                self.presence(out, now);
            }
        }
        if !self.finished && self.timers[T_RECOVERY] <= now {
            self.timers[T_RECOVERY] = NONE;
            self.resume_clock(out, now);
        }
        false
    }
}

/// Read-only view of a live game for tests, the REST layer and diagnostics.
pub struct GameView<'a> {
    pub header: &'a codec::CreateRec,
    pub game: &'a Game,
    pub clock: &'a Clock,
    /// Clock after each move (empty once the game finished).
    pub clk_cs: &'a [u32],
    pub finished: bool,
    pub conns: [Option<ConnRef>; 2],
    /// Watchers: logged-in spectators plus guests.
    pub spectators: usize,
    /// Guests among `spectators`.
    pub guests: usize,
    /// The game's `v` including events the shard added itself.
    pub v: u32,
}

/// One shard's games, timers and index. See the module docs.
pub struct ShardCore {
    cfg: ShardConfig,
    games: Slab<GameEntry>,
    by_id: HashMap<u64, u32>,
    /// Games each socket is in (players also while `away`), for `ConnGone`/`ConnBack`.
    conns: HashMap<ConnRef, Vec<u32>>,
    heap: BinaryHeap<Reverse<(u64, u32, u32)>>,
    next_gen: u32,
    seq: u64,
    buf: BytesMut,
    draining: bool,
    snap_pass: u64,
    snap_cursor: usize,
    /// The pass reached the end of the slab; `snap_mark` is the journal sequence there.
    snap_wrapped: bool,
    snap_mark: u64,
    snap_failed: Option<u64>,
    /// `Input::Recover`s announced by `Input::ExpectRecoveries` that have no outcome yet. While
    /// it is above zero a snapshot pass is deferred.
    recoveries_pending: u32,
    /// `Flag` claims wait for the next `Tick`, after every queued move was stepped.
    flag_claims: Vec<(ConnRef, GameHandle)>,
    last_now: u64,
    /// Slot of the game being handled, to attribute a caught panic.
    cur: Option<u32>,
    #[cfg(test)]
    panic_on_game: Option<u64>,
}

impl ShardCore {
    pub fn new(cfg: ShardConfig) -> Self {
        Self {
            games: Slab::new(),
            by_id: HashMap::new(),
            conns: HashMap::new(),
            heap: BinaryHeap::new(),
            next_gen: 0,
            seq: 0,
            buf: BytesMut::new(),
            draining: false,
            snap_pass: 0,
            snap_cursor: 0,
            snap_wrapped: false,
            snap_mark: 0,
            snap_failed: None,
            recoveries_pending: 0,
            flag_claims: Vec::new(),
            last_now: 0,
            cur: None,
            #[cfg(test)]
            panic_on_game: None,
            cfg: ShardConfig {
                max_games: cfg.max_games.min(u32::MAX as usize - 1),
                // A zero slack could arm the flag timer at the deadline itself, before the
                // clock calls the side flagged.
                flag_slack_cs: cfg.flag_slack_cs.max(1),
                ..cfg
            },
        }
    }

    pub fn config(&self) -> &ShardConfig {
        &self.cfg
    }

    /// Journal records emitted so far; the next gated frame waits for this value.
    pub fn journal_seq(&self) -> u64 {
        self.seq
    }

    /// Games in memory (live and finished-but-not-evicted).
    pub fn games_in_memory(&self) -> usize {
        self.games.len()
    }

    pub fn is_draining(&self) -> bool {
        self.draining
    }

    /// Recoveries announced and not yet answered ([`Input::ExpectRecoveries`]). The store driver
    /// starts no rotation pass while this is above zero (the core defers it anyway).
    pub fn recoveries_pending(&self) -> u32 {
        self.recoveries_pending
    }

    /// Entries of the deadline heap including stale ones (for the compaction test).
    pub fn heap_len(&self) -> usize {
        self.heap.len()
    }

    /// The live listing of this shard, sorted by game id: games that are not finished and whose
    /// `Create` record the writer has committed (`committed` is the shard's committed mark), so
    /// a crash never forgets a game that was listed.
    pub fn live_rows(&self, committed: u64) -> Vec<LiveRow> {
        let mut rows: Vec<LiveRow> = self
            .games
            .iter()
            .map(|(_, e)| e)
            .filter(|e| !e.finished && e.create_mark <= committed)
            .map(|e| LiveRow {
                id: e.header.game_id,
                white: e.header.white,
                black: e.header.black,
                white_name: Arc::clone(&e.players[0].name),
                black_name: Arc::clone(&e.players[1].name),
                white_rating: e.players[0].rating,
                black_rating: e.players[1].rating,
                initial_cs: e.header.initial_cs,
                increment_cs: e.header.increment_cs,
                rated: e.header.rated,
                ply: e.game.ply(),
                last_move_unix_ms: self
                    .cfg
                    .wall_base_ms
                    .saturating_add(e.last_move_cs.saturating_mul(10)),
            })
            .collect();
        rows.sort_unstable_by_key(|r| r.id);
        rows
    }

    pub fn handle_of(&self, game_id: u64) -> Option<GameHandle> {
        let &key = self.by_id.get(&game_id)?;
        Some(GameHandle {
            shard: self.cfg.shard,
            key,
            generation: self.games.get(key as usize)?.generation,
            game_id,
        })
    }

    pub fn view(&self, handle: GameHandle) -> Option<GameView<'_>> {
        if handle.shard != self.cfg.shard {
            return None;
        }
        let e = self.games.get(handle.key as usize)?;
        (e.generation == handle.generation).then(|| GameView {
            header: &e.header,
            game: &e.game,
            clock: &e.clock,
            clk_cs: &e.clk_cs,
            finished: e.finished,
            conns: [e.players[0].conn, e.players[1].conn],
            spectators: e.watchers(),
            guests: e.guests(),
            v: e.v(),
        })
    }

    /// Steps one input with a fresh [`Effects`].
    pub fn step(&mut self, now_cs: u64, input: Input) -> Effects {
        let mut fx = Effects::default();
        self.step_into(now_cs, input, &mut fx);
        fx
    }

    /// Steps one input, appending to `fx` (reuse it across steps; the caller clears it).
    pub fn step_into(&mut self, now_cs: u64, input: Input, fx: &mut Effects) {
        self.cur = None;
        self.last_now = now_cs;
        let result = catch_unwind(AssertUnwindSafe(|| self.dispatch(now_cs, input, fx)));
        if result.is_err() {
            self.abort_after_panic(now_cs, fx);
        }
        self.cur = None;
        fx.next_wake = self.next_wake();
    }

    fn dispatch(&mut self, now: u64, input: Input, fx: &mut Effects) {
        match input {
            Input::CreateGame(c) => self.create(now, *c, fx),
            Input::Move(m) => self.on_move(now, m, fx),
            Input::Act { conn, game, action } => self.on_act(now, conn, game, action, fx),
            Input::Subscribe {
                conn,
                game_id,
                user,
                guest,
            } => {
                let user = if guest { None } else { user };
                self.subscribe(now, conn, game_id, user, guest, fx);
            }
            Input::Unsubscribe { conn, game } => self.unsubscribe(now, conn, game, fx),
            Input::UnsubscribeId { conn, game_id } => {
                if let Some(game) = self.handle_of(game_id) {
                    self.unsubscribe(now, conn, game, fx);
                }
            }
            Input::Resync { conn, game, v } => self.resync(now, conn, game, v, fx),
            Input::ConnGone { conn } => self.conn_gone(now, conn, fx),
            Input::ConnBack { conn } => self.conn_back(now, conn, fx),
            Input::Tick => self.expire(now, fx),
            Input::Recover(r) => self.recover(now, *r, fx),
            Input::ExpectRecoveries { count } => {
                self.recoveries_pending = self.recoveries_pending.saturating_add(count);
            }
            Input::Drain { after_ms } => self.drain(now, after_ms, fx),
            Input::Shutdown => {
                if !self.draining {
                    self.drain(now, 0, fx);
                }
                // Not deferred by pending recoveries: this is the last chance to journal every
                // live game, and an unrecovered one is still in the tables read at start.
                self.snapshot_pass(u32::MAX, true, fx);
                fx.shutdown = true;
            }
            Input::Snapshot { limit, begin } => self.snapshot(limit, begin, fx),
        }
    }

    // ---- lookup and index ------------------------------------------------------------

    fn find(&self, handle: GameHandle) -> Option<u32> {
        if handle.shard != self.cfg.shard {
            return None;
        }
        self.games
            .get(handle.key as usize)
            .is_some_and(|e| e.generation == handle.generation)
            .then_some(handle.key)
    }

    fn err_to(&mut self, conn: ConnRef, gid: Option<&[u8; 8]>, code: ErrCode, fx: &mut Effects) {
        let mut out = Out {
            buf: &mut self.buf,
            fx,
            seq: &mut self.seq,
            cfg: &self.cfg,
        };
        out.err(conn, gid, code);
    }

    /// `err gone` for a game this shard no longer holds, carrying its id so a client that has
    /// no other way to learn the outcome stops waiting (a handle always names its game).
    fn gone(&mut self, conn: ConnRef, game_id: u64, fx: &mut Effects) {
        fx.metrics.stale_handles += 1;
        let gid = GameId::new(game_id).map(GameId::encode);
        self.err_to(conn, gid.as_ref(), ErrCode::Gone, fx);
    }

    fn stale(&mut self, conn: ConnRef, handle: GameHandle, fx: &mut Effects) {
        self.gone(conn, handle.game_id, fx);
    }

    fn resolve_player(
        &mut self,
        conn: ConnRef,
        handle: GameHandle,
        fx: &mut Effects,
    ) -> Option<(u32, Color)> {
        let Some(key) = self.find(handle) else {
            self.stale(conn, handle, fx);
            return None;
        };
        self.cur = Some(key);
        let e = &self.games[key as usize];
        match e.color_of(conn) {
            Some(color) => Some((key, color)),
            None => {
                let gid = e.gid;
                let code = if e.players.iter().any(|p| p.away == Some(conn)) {
                    ErrCode::Away
                } else {
                    ErrCode::NotPlayer
                };
                self.err_to(conn, Some(&gid), code, fx);
                None
            }
        }
    }

    fn index_add(&mut self, conn: ConnRef, key: u32) {
        let keys = self.conns.entry(conn).or_default();
        if !keys.contains(&key) {
            keys.push(key);
        }
    }

    fn index_remove(&mut self, conn: ConnRef, key: u32) {
        if let Some(keys) = self.conns.get_mut(&conn) {
            if let Some(at) = keys.iter().position(|&k| k == key) {
                keys.swap_remove(at);
            }
            if keys.is_empty() {
                self.conns.remove(&conn);
            }
        }
    }

    // ---- timers ----------------------------------------------------------------------

    fn rearm(&mut self, key: u32) {
        let Some(e) = self.games.get_mut(key as usize) else {
            return;
        };
        let next = e.min_timer();
        if next == e.armed {
            return;
        }
        e.armed = next;
        if next != NONE {
            self.heap.push(Reverse((next, key, e.generation)));
        }
    }

    fn compact_heap(&mut self, fx: &mut Effects) {
        self.cur = None;
        if self.heap.len() <= 2 * self.games.len() + 64 {
            return;
        }
        let games = &self.games;
        self.heap.retain(|&Reverse((deadline, key, generation))| {
            games
                .get(key as usize)
                .is_some_and(|e| e.generation == generation && e.armed == deadline)
        });
        fx.metrics.heap_compactions += 1;
    }

    fn next_wake(&mut self) -> Option<u64> {
        if !self.flag_claims.is_empty() {
            return Some(self.last_now);
        }
        while let Some(&Reverse((deadline, key, generation))) = self.heap.peek() {
            if self
                .games
                .get(key as usize)
                .is_some_and(|e| e.generation == generation && e.armed == deadline)
            {
                return Some(deadline);
            }
            self.heap.pop();
        }
        None
    }

    fn expire(&mut self, now: u64, fx: &mut Effects) {
        self.process_flag_claims(now, fx);
        while let Some(&Reverse((deadline, key, generation))) = self.heap.peek() {
            if deadline > now {
                break;
            }
            self.heap.pop();
            let valid = self
                .games
                .get(key as usize)
                .is_some_and(|e| e.generation == generation && e.armed == deadline);
            if !valid {
                continue;
            }
            self.cur = Some(key);
            let evict = {
                let Self {
                    games,
                    buf,
                    seq,
                    cfg,
                    ..
                } = self;
                let e = &mut games[key as usize];
                e.armed = NONE;
                fx.metrics.timers_fired += 1;
                let mut out = Out { buf, fx, seq, cfg };
                e.fire(&mut out, now)
            };
            if evict {
                self.evict(key, fx);
            } else {
                self.rearm(key);
            }
            self.cur = None;
        }
        self.compact_heap(fx);
    }

    fn evict(&mut self, key: u32, fx: &mut Effects) {
        let e = self.games.remove(key as usize);
        self.by_id.remove(&e.header.game_id);
        for conn in e.all_conns() {
            self.index_remove(conn, key);
        }
        fx.notices.push(Notice::Evicted {
            game_id: e.header.game_id,
            handle: GameHandle {
                shard: self.cfg.shard,
                key,
                generation: e.generation,
                game_id: e.header.game_id,
            },
        });
    }

    // ---- creation and recovery -------------------------------------------------------

    fn refuse_new(&self, id: u64) -> Option<Refusal> {
        if self.draining {
            Some(Refusal::Draining)
        } else if GameId::new(id).is_none() {
            Some(Refusal::BadId)
        } else if self.by_id.contains_key(&id) {
            Some(Refusal::Duplicate)
        } else if self.games.len() >= self.cfg.max_games {
            Some(Refusal::Capacity)
        } else {
            None
        }
    }

    fn insert(&mut self, mut e: GameEntry) -> (u32, GameHandle) {
        self.next_gen = self.next_gen.wrapping_add(1);
        e.generation = self.next_gen;
        let id = e.header.game_id;
        let generation = e.generation;
        let key = to_key(self.games.insert(e));
        self.by_id.insert(id, key);
        (
            key,
            GameHandle {
                shard: self.cfg.shard,
                key,
                generation,
                game_id: id,
            },
        )
    }

    fn entry(
        header: codec::CreateRec,
        game: Game,
        clock: Clock,
        clk_cs: Vec<u32>,
        [white, black]: [PlayerInit; 2],
        named: bool,
        now: u64,
    ) -> Option<GameEntry> {
        let gid = GameId::new(header.game_id)?.encode();
        let players = [
            Player::new(header.white, white, now),
            Player::new(header.black, black, now),
        ];
        Some(GameEntry {
            generation: 0,
            gid,
            header,
            game,
            clock,
            clk_cs,
            players,
            named,
            spectators: None,
            full_cache: None,
            timers: [NONE; T_COUNT],
            armed: NONE,
            finished: false,
            forced: false,
            v_extra: 0,
            last_move_v: 0,
            end_gate: None,
            create_mark: 0,
            last_move_cs: now,
            frozen: false,
        })
    }

    fn create(&mut self, now: u64, c: CreateGame, fx: &mut Effects) {
        let id = c.header.game_id;
        if let Some(why) = self.refuse_new(id) {
            fx.notices.push(Notice::CreateRefused { game_id: id, why });
            return;
        }
        let config = ClockConfig::new(c.header.initial_cs, c.header.increment_cs);
        let header = c.header;
        let Some(mut e) = Self::entry(
            header.clone(),
            Game::new(),
            Clock::new(config),
            Vec::new(),
            [c.white, c.black],
            true,
            now,
        ) else {
            fx.notices.push(Notice::CreateRefused {
                game_id: id,
                why: Refusal::BadId,
            });
            return;
        };
        e.timers[T_FIRST] = now.saturating_add(first_move_window_cs(&config));
        let (key, handle) = self.insert(e);
        self.cur = Some(key);
        let (conns, create_mark) = {
            let Self {
                games,
                buf,
                seq,
                cfg,
                ..
            } = self;
            let e = &games[key as usize];
            let mut out = Out { buf, fx, seq, cfg };
            let mark = out.journal(JournalRec::Create(header));
            for i in 0..2 {
                if let Some(conn) = e.players[i].conn {
                    wire::write_start(out.buf, &e.gid, color_at(i));
                    out.send_conn(conn, Some(mark));
                }
            }
            ([e.players[0].conn, e.players[1].conn], mark)
        };
        self.games[key as usize].create_mark = create_mark;
        for conn in conns.into_iter().flatten() {
            self.index_add(conn, key);
            fx.notices.push(Notice::Bound {
                conn,
                game_id: id,
                handle,
            });
        }
        fx.notices.push(Notice::Created {
            game_id: id,
            handle,
        });
        fx.metrics.games_created += 1;
        self.rearm(key);
        self.compact_heap(fx);
    }

    /// Rebuilds one live game from the journal. Every outcome (rebuilt, refused, failed) counts
    /// the recovery as answered. A rebuilt game that is still running journals a `Snapshot` of
    /// itself at once: its only durable copy was in the tables read at start, and the next
    /// rotation drops the older one. A game that cannot be rebuilt is ended as aborted
    /// ([`ShardCore::abort_unrecovered`]) so it is archived instead of vanishing.
    fn recover(&mut self, now: u64, r: RecoverIn, fx: &mut Effects) {
        let id = r.snapshot.header.game_id;
        self.recoveries_pending = self.recoveries_pending.saturating_sub(1);
        if let Some(why) = self.refuse_new(id) {
            fx.notices.push(Notice::RecoverRefused { game_id: id, why });
            // A full shard cannot host the game: archive it. A draining shard leaves it in the
            // journal for the next start, and a duplicate is a game that is alive.
            if why == Refusal::Capacity {
                self.abort_unrecovered(now, &r, fx);
            }
            return;
        }
        let rec = match codec::recover(&r.snapshot, &r.tail) {
            Ok(rec) => rec,
            Err(error) => {
                fx.notices
                    .push(Notice::RecoverFailed { game_id: id, error });
                self.abort_unrecovered(now, &r, fx);
                return;
            }
        };
        let over = rec.game.is_over();
        let ply = rec.game.ply();
        let config = *rec.clock.config();
        // `codec::recover` builds the moves and the clock log together, so the capture cannot
        // disagree; a failure is still a failed recovery, never a game without a durable copy.
        let snapshot = if over {
            None
        } else {
            match SnapshotRec::capture(&rec.header, &rec.game, &rec.clk_cs, &rec.clock) {
                Ok(snapshot) => Some(snapshot),
                Err(_) => {
                    fx.notices.push(Notice::RecoverFailed {
                        game_id: id,
                        error: codec::RecoverError::LengthMismatch,
                    });
                    self.abort_unrecovered(now, &r, fx);
                    return;
                }
            }
        };
        let Some(mut e) = Self::entry(
            rec.header,
            rec.game,
            rec.clock,
            rec.clk_cs,
            [r.white, r.black],
            false,
            now,
        ) else {
            fx.notices.push(Notice::RecoverRefused {
                game_id: id,
                why: Refusal::BadId,
            });
            return;
        };
        if !over {
            if ply >= 2 {
                // Abandon windows start when the clock resumes (`resume_clock`).
                e.timers[T_RECOVERY] = now.saturating_add(self.cfg.recovery_pause_cs);
            } else {
                e.timers[T_FIRST] = now.saturating_add(first_move_window_cs(&config));
            }
        }
        e.last_move_v = e.game.v();
        let (key, handle) = self.insert(e);
        self.cur = Some(key);
        {
            let Self {
                games,
                buf,
                seq,
                cfg,
                ..
            } = self;
            let e = &mut games[key as usize];
            let mut out = Out { buf, fx, seq, cfg };
            if let Some(snapshot) = snapshot {
                out.journal(JournalRec::Snapshot(snapshot));
            } else {
                e.v_extra = 1;
                let v = e.v();
                let status = e.game.status();
                let reason = match status {
                    GStatus::Ended(reason) => reason,
                    GStatus::Started => Reason::Aborted,
                };
                let result = e.game.result();
                e.finish(
                    &mut out,
                    now,
                    now,
                    v,
                    reason.as_str(),
                    result,
                    status.into(),
                    result.into(),
                );
            }
        }
        fx.notices.push(Notice::Recovered {
            game_id: id,
            handle,
        });
        fx.metrics.games_recovered += 1;
        self.rearm(key);
        self.compact_heap(fx);
    }

    /// Ends a game that cannot be hosted as aborted and unrated: an `End` record (so the next
    /// start does not try again) and an [`Ended`] (so the archive has the game and the players
    /// can find it). The moves are archived when they replay.
    fn abort_unrecovered(&mut self, now: u64, r: &RecoverIn, fx: &mut Effects) {
        let header = r.snapshot.header.clone();
        let (moves, clk_cs) = codec::recover(&r.snapshot, &r.tail)
            .map(|rec| (rec.game.moves().to_vec(), rec.clk_cs))
            .unwrap_or_default();
        tracing::error!(
            game = header.game_id,
            "a live game could not be recovered; archived as aborted"
        );
        let Self { buf, seq, cfg, .. } = self;
        let mut out = Out { buf, fx, seq, cfg };
        let end_ms = out.wall(now);
        out.journal(JournalRec::End(EndRec {
            game_id: header.game_id,
            status: codec::Status::Aborted,
            outcome: codec::Outcome::None,
            end_ms,
        }));
        out.fx.ended.push(Ended {
            header,
            status: codec::Status::Aborted,
            outcome: codec::Outcome::None,
            end_ms,
            moves,
            clk_cs,
            rating_hints: [r.white.rating, r.black.rating],
            names: None,
        });
        out.fx.metrics.games_recover_aborted += 1;
    }

    // ---- commands --------------------------------------------------------------------

    /// `err busy` for a game command while the shard drains. No result may be created then:
    /// its `end` frame could not be delivered before the sockets close.
    fn busy(&mut self, conn: ConnRef, handle: GameHandle, fx: &mut Effects) {
        let Some(key) = self.find(handle) else {
            self.stale(conn, handle, fx);
            return;
        };
        let gid = self.games[key as usize].gid;
        self.err_to(conn, Some(&gid), ErrCode::Busy, fx);
    }

    fn on_move(&mut self, now: u64, m: MoveIn, fx: &mut Effects) {
        if self.draining {
            self.busy(m.conn, m.game, fx);
            return;
        }
        let Some((key, color)) = self.resolve_player(m.conn, m.game, fx) else {
            return;
        };
        #[cfg(test)]
        if self
            .panic_on_game
            .is_some_and(|id| id == self.games[key as usize].header.game_id)
        {
            panic!("injected test panic");
        }
        let Self {
            games,
            buf,
            seq,
            cfg,
            ..
        } = self;
        let e = &mut games[key as usize];
        let mut out = Out { buf, fx, seq, cfg };
        match e.try_move(&mut out, now, color, &m) {
            Ok(()) => {}
            Err(code) => {
                let gid = e.gid;
                out.err(m.conn, Some(&gid), code);
                if code == ErrCode::Stale {
                    out.fx.metrics.resyncs += 1;
                    e.full_to(&mut out, m.conn, now);
                }
            }
        }
        self.rearm(key);
        self.compact_heap(fx);
    }

    fn on_act(
        &mut self,
        now: u64,
        conn: ConnRef,
        game: GameHandle,
        action: Action,
        fx: &mut Effects,
    ) {
        if action == Action::Flag && !self.draining {
            self.flag_claims.push((conn, game));
            return;
        }
        self.act_now(now, conn, game, action, fx);
    }

    /// Answers the queued flag claims. Called at `Tick`, after every queued input (so a move
    /// stamped before the deadline has been stepped) like the flag timer itself.
    fn process_flag_claims(&mut self, now: u64, fx: &mut Effects) {
        for (conn, game) in std::mem::take(&mut self.flag_claims) {
            self.act_now(now, conn, game, Action::Flag, fx);
            self.cur = None;
        }
    }

    fn act_now(
        &mut self,
        now: u64,
        conn: ConnRef,
        game: GameHandle,
        action: Action,
        fx: &mut Effects,
    ) {
        if self.draining {
            self.busy(conn, game, fx);
            return;
        }
        let Some((key, color)) = self.resolve_player(conn, game, fx) else {
            return;
        };
        {
            let Self {
                games,
                buf,
                seq,
                cfg,
                ..
            } = self;
            let e = &mut games[key as usize];
            let mut out = Out { buf, fx, seq, cfg };
            if let Err(code) = e.act(&mut out, now, color, action) {
                let gid = e.gid;
                out.err(conn, Some(&gid), code);
            }
        }
        self.rearm(key);
    }

    fn subscribe(
        &mut self,
        now: u64,
        conn: ConnRef,
        game_id: u64,
        user: Option<u64>,
        guest: bool,
        fx: &mut Effects,
    ) {
        let Some(&key) = self.by_id.get(&game_id) else {
            // A guest never costs an archive lookup: it asks the public API instead.
            if self.cfg.sub_miss_notice && !guest {
                fx.metrics.stale_handles += 1;
                fx.notices.push(Notice::SubMiss { conn, game_id });
            } else {
                self.gone(conn, game_id, fx);
                fx.notices.push(Notice::SubRefused { conn, game_id });
            }
            return;
        };
        self.cur = Some(key);
        let mut drop_from_index: [Option<ConnRef>; 2] = [None, None];
        let admitted = {
            let Self {
                games,
                buf,
                seq,
                cfg,
                ..
            } = self;
            let e = &mut games[key as usize];
            let mut out = Out { buf, fx, seq, cfg };
            if guest && !e.header.rated {
                let gid = e.gid;
                out.err(conn, Some(&gid), ErrCode::Private);
                out.fx.notices.push(Notice::SubRefused { conn, game_id });
                return;
            }
            let side = user.and_then(|u| (0..2).find(|&i| e.players[i].id == u));
            let mut admitted = true;
            let mut announce = false;
            match side {
                Some(i) if e.players[i].conn == Some(conn) => {}
                Some(i) => {
                    e.remove_spectator(conn);
                    let (old_conn, old_away) = e.attach(i, conn);
                    if let Some(old) = old_conn {
                        let gid = e.gid;
                        out.err(old, Some(&gid), ErrCode::Displaced);
                        if !e.add_spectator(old, cfg.max_spectators) {
                            drop_from_index[0] = Some(old);
                        }
                    }
                    drop_from_index[1] = old_away;
                    announce = true;
                }
                None if e.is_member(conn) => {}
                None if guest => {
                    admitted = e.add_watcher(conn, true, cfg.max_guests_per_game);
                }
                None => {
                    admitted = e.add_spectator(conn, cfg.max_spectators);
                }
            }
            if admitted {
                e.full_to(&mut out, conn, now);
                if announce {
                    e.presence(&mut out, now);
                }
                if side.is_some_and(|i| color_at(i) == e.game.turn()) {
                    e.resume_clock(&mut out, now);
                }
            } else {
                let gid = e.gid;
                out.err(conn, Some(&gid), ErrCode::Capacity);
                out.fx.notices.push(Notice::SubRefused { conn, game_id });
                if guest {
                    out.fx.metrics.guests_refused += 1;
                } else {
                    out.fx.metrics.spectator_refused += 1;
                }
            }
            admitted
        };
        for old in drop_from_index.into_iter().flatten() {
            if old != conn {
                self.index_remove(old, key);
            }
        }
        if admitted {
            self.index_add(conn, key);
            fx.notices.push(Notice::Bound {
                conn,
                game_id,
                handle: GameHandle {
                    shard: self.cfg.shard,
                    key,
                    generation: self.games[key as usize].generation,
                    game_id,
                },
            });
        }
        self.rearm(key);
    }

    fn unsubscribe(&mut self, now: u64, conn: ConnRef, game: GameHandle, fx: &mut Effects) {
        let Some(key) = self.find(game) else {
            return;
        };
        self.cur = Some(key);
        let left = {
            let Self {
                games,
                buf,
                seq,
                cfg,
                ..
            } = self;
            let e = &mut games[key as usize];
            let mut out = Out { buf, fx, seq, cfg };
            if let Some(color) = e.color_of(conn) {
                e.detach(ci(color), false, now);
                e.presence(&mut out, now);
                true
            } else {
                e.remove_spectator(conn)
            }
        };
        if left {
            self.index_remove(conn, key);
        }
        self.rearm(key);
    }

    fn resync(&mut self, now: u64, conn: ConnRef, game: GameHandle, v: u32, fx: &mut Effects) {
        let Some(key) = self.find(game) else {
            self.stale(conn, game, fx);
            return;
        };
        self.cur = Some(key);
        let Self {
            games,
            buf,
            seq,
            cfg,
            ..
        } = self;
        let e = &mut games[key as usize];
        let mut out = Out { buf, fx, seq, cfg };
        if e.is_member(conn) {
            out.fx.metrics.resyncs += 1;
            out.fx.metrics.resync_gap_events += u64::from(e.v().saturating_sub(v));
            e.full_to(&mut out, conn, now);
        } else if e.players.iter().any(|p| p.away == Some(conn)) {
            let gid = e.gid;
            out.err(conn, Some(&gid), ErrCode::Away);
        } else {
            let gid = e.gid;
            out.fx.metrics.stale_handles += 1;
            out.err(conn, Some(&gid), ErrCode::Gone);
        }
        self.rearm(key);
    }

    fn conn_gone(&mut self, now: u64, conn: ConnRef, fx: &mut Effects) {
        let Some(keys) = self.conns.remove(&conn) else {
            return;
        };
        let mut keep = Vec::new();
        for &key in &keys {
            self.cur = Some(key);
            {
                let Self {
                    games,
                    buf,
                    seq,
                    cfg,
                    ..
                } = self;
                let Some(e) = games.get_mut(key as usize) else {
                    continue;
                };
                let mut out = Out { buf, fx, seq, cfg };
                if let Some(color) = e.color_of(conn) {
                    e.detach(ci(color), true, now);
                    e.presence(&mut out, now);
                    keep.push(key);
                } else if e.players.iter().any(|p| p.away == Some(conn)) {
                    keep.push(key);
                } else {
                    e.remove_spectator(conn);
                }
            }
            self.rearm(key);
        }
        if !keep.is_empty() {
            self.conns.insert(conn, keep);
        }
        self.cur = None;
    }

    fn conn_back(&mut self, now: u64, conn: ConnRef, fx: &mut Effects) {
        let Some(keys) = self.conns.get(&conn).cloned() else {
            return;
        };
        for key in keys {
            self.cur = Some(key);
            {
                let Self {
                    games,
                    buf,
                    seq,
                    cfg,
                    ..
                } = self;
                let Some(e) = games.get_mut(key as usize) else {
                    continue;
                };
                let Some(i) = (0..2).find(|&i| e.players[i].away == Some(conn)) else {
                    continue;
                };
                let mut out = Out { buf, fx, seq, cfg };
                e.attach(i, conn);
                e.full_to(&mut out, conn, now);
                e.presence(&mut out, now);
                if color_at(i) == e.game.turn() {
                    e.resume_clock(&mut out, now);
                }
            }
            self.rearm(key);
        }
        self.cur = None;
    }

    // ---- shutdown, snapshots, panics -------------------------------------------------

    /// Ends, as the flag timer would, every running game whose clock has already run out at
    /// `now`, and answers the flag claims that were queued: a result that is due is created
    /// before the freeze, so a player whose time was up never gets it back after the restart.
    /// (A move of the loser stamped before the deadline but still in flight loses the race to
    /// the drain; the flag slack, 5 cs, bounds that window.)
    fn settle_flags(&mut self, now: u64, fx: &mut Effects) {
        self.process_flag_claims(now, fx);
        for key in 0..self.games.capacity() {
            if !self
                .games
                .get(key)
                .is_some_and(|e| !e.finished && e.clock.is_flagged(now))
            {
                continue;
            }
            self.cur = Some(to_key(key));
            {
                let Self {
                    games,
                    buf,
                    seq,
                    cfg,
                    ..
                } = self;
                let e = &mut games[key];
                if let Some(loser) = e.clock.flag(now) {
                    fx.metrics.flags += 1;
                    if let Ok((events, prev)) = e.apply(Cmd::Flag { loser }) {
                        let mut out = Out { buf, fx, seq, cfg };
                        e.publish(&mut out, now, now, events, prev);
                    }
                }
            }
            self.rearm(to_key(key));
        }
        self.cur = None;
    }

    fn drain(&mut self, now: u64, after_ms: u32, fx: &mut Effects) {
        self.settle_flags(now, fx);
        self.draining = true;
        // Freeze: a deadline that fired now would create a result (`flag`, `noStart`) whose
        // `end` frame the closing sockets cannot carry. Recovery restores every clock to the
        // last journaled move, so nothing the players did is lost.
        for key in 0..self.games.capacity() {
            if let Some(e) = self.games.get_mut(key) {
                e.frozen = true;
                self.rearm(to_key(key));
            }
        }
        let Self {
            games,
            buf,
            seq,
            cfg,
            ..
        } = self;
        let mut out = Out { buf, fx, seq, cfg };
        wire::write_reconnect(out.buf, after_ms);
        let start = out.fx.conns.len();
        let mut seen = HashSet::new();
        for (_, e) in games.iter() {
            let mut audience = Vec::new();
            e.audience(&mut audience);
            for conn in audience {
                if seen.insert(conn) {
                    out.fx.conns.push(conn);
                }
            }
        }
        out.finish_frame(start, None);
    }

    /// One step of a snapshot pass (journal rotation), unless recoveries are pending: then the
    /// step does nothing and reports `deferred`, so a pass cannot wrap (and the old journal
    /// table be dropped) while a game that was announced is not yet journaled.
    fn snapshot(&mut self, limit: u32, begin: bool, fx: &mut Effects) {
        if self.recoveries_pending > 0 {
            fx.snapshot = Some(SnapshotProgress {
                pass: self.snap_pass,
                wrapped: false,
                seq_mark: self.seq,
                failed: None,
                deferred: true,
            });
            return;
        }
        self.snapshot_pass(limit, begin, fx);
    }

    /// The pass itself. `begin` starts a new pass at slot 0; otherwise the pass continues.
    /// Reports [`SnapshotProgress`]: a capture failure fails the pass (no wrap, `failed` names
    /// the game) and the pass stays failed until the next `begin`.
    fn snapshot_pass(&mut self, limit: u32, begin: bool, fx: &mut Effects) {
        if begin {
            self.snap_pass += 1;
            self.snap_cursor = 0;
            self.snap_wrapped = false;
            self.snap_failed = None;
        }
        let upper = self.games.capacity();
        let mut left = limit;
        while left > 0 && !self.snap_wrapped && self.snap_failed.is_none() {
            let key = self.snap_cursor;
            if key >= upper {
                self.snap_wrapped = true;
                self.snap_mark = self.seq;
                break;
            }
            self.snap_cursor += 1;
            let Some(e) = self.games.get(key).filter(|e| !e.finished) else {
                continue;
            };
            match SnapshotRec::capture(&e.header, &e.game, &e.clk_cs, &e.clock) {
                Ok(snap) => {
                    self.seq += 1;
                    fx.journal.push(JournalRec::Snapshot(snap));
                    left -= 1;
                }
                Err(error) => {
                    tracing::error!(?error, "snapshot capture failed; the pass fails");
                    self.snap_failed = Some(e.header.game_id);
                }
            }
        }
        fx.snapshot = Some(SnapshotProgress {
            pass: self.snap_pass,
            wrapped: self.snap_wrapped,
            seq_mark: if self.snap_wrapped {
                self.snap_mark
            } else {
                self.seq
            },
            failed: self.snap_failed,
            deferred: false,
        });
    }

    fn abort_after_panic(&mut self, now: u64, fx: &mut Effects) {
        fx.metrics.panics += 1;
        // A frame may have been half written when the panic hit.
        self.buf.clear();
        tracing::error!("panic caught in a shard step; aborting the game being handled");
        let Some(key) = self.cur.take() else {
            return;
        };
        {
            let Self {
                games,
                buf,
                seq,
                cfg,
                ..
            } = self;
            let Some(e) = games.get_mut(key as usize).filter(|e| !e.finished) else {
                return;
            };
            let mut out = Out { buf, fx, seq, cfg };
            e.forced = true;
            e.v_extra = e.v_extra.saturating_add(1);
            let v = e.v();
            e.finish(
                &mut out,
                now,
                now,
                v,
                Reason::Aborted.as_str(),
                GameResult::Unfinished,
                codec::Status::Aborted,
                codec::Outcome::None,
            );
        }
        self.rearm(key);
    }
}

#[cfg(test)]
#[path = "engine_tests.rs"]
mod tests;
