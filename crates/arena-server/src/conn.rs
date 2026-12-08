//! One task per WebSocket (`docs/ARCHITECTURE.md` §3, `docs/PROTOCOL.md` "Socket lifecycle").
//!
//! Lifecycle: upgrade done -> **first frame is auth** (within the first-frame timeout) -> `hello`
//! -> loop { inbound frame | queued server frame | close request } -> close frame -> `ConnGone`
//! to every shard the socket spoke to or was bound to a game on, after its last message. The
//! cleanup is a drop guard ([`Cleanup`]): a panic or a cancelled task still removes the socket
//! from the registry and tells the shards.
//!
//! A **guest** socket (`GET /watch`, D-52) skips the auth frame: `hello` goes out at once, and the
//! socket may only send `p`, `sub`, `unsub` and `resync` (any other known command closes 4400, an
//! unknown type is ignored as for players), under its own message bucket and subscription cap.
//! It subscribes as a guest (rated games only, no archive lookup) and never reaches the lobby.
//!
//! The seat of a player is derived only from the verified ticket (or resume token): a client
//! field naming a user is never read. Frames from the shards arrive through the socket's bounded
//! queue, written to the wire here; the shard never waits for this task.

use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use arena_core::ids::GameId;
use axum::extract::ws::{CloseFrame, Message, Utf8Bytes, WebSocket};
use bytes::{Bytes, BytesMut};
use serde::Deserialize;
use tokio::sync::mpsc;
use tokio::sync::mpsc::error::TrySendError;
use tokio::time::{timeout, timeout_at};

use crate::admission::{Admission, Admitted, Refusal};
use crate::auth::{Auth, Reject, RevocationsFull, Session};
use crate::bucket::TokenBucket;
use crate::close::CloseReason;
use crate::config::{Limits, SpectateSection};
use crate::lobby::{LobbyHandle, LobbyMsg, Origin, Req, Who};
use crate::metrics::{self, Metrics};
use crate::registry::{ConnShared, Registration, Registry, ShardSet};
use crate::shard::{ConnRef, GameHandle, Input, MoveIn, MoveSpec, mono_now_cs, shard_of};
use crate::wire::{self, ClientFrame, ErrCode, HelloView, parse_client};

/// How long a closing socket waits for the peer's close reply before it is dropped.
const CLOSE_WAIT: Duration = Duration::from_secs(1);
/// An unanswered RTT probe is replaced after this long.
const PROBE_TIMEOUT: Duration = Duration::from_secs(5);
/// Games one socket may be subscribed to at once (as a player or a spectator). Each is a slot in
/// that game's spectator list, so the cap bounds what one socket can take from the game shards;
/// a seventeenth `sub` is answered `err capacity`.
pub const MAX_SUBS: usize = 16;

/// Wall clock in Unix milliseconds. Used for tickets and `ts` fields, never for game clocks.
pub fn unix_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX))
}

/// Does a user hold a live game? While the server sheds load (writer lag) it admits only sockets
/// of users for whom this is true: a player must be able to come back to the game the others
/// are waiting on, a newcomer can retry. The lobby of slice 7 implements it over its own index
/// of live games; it is called once per authenticated socket while shedding, never otherwise,
/// and must not block.
pub trait LiveGames: Send + Sync + 'static {
    fn has_live_game(&self, user: u64) -> bool;

    /// The user's live game, told to the client in `hello` so it can `sub` to a game whose
    /// `start` it missed.
    fn live_game(&self, _user: u64) -> Option<u64> {
        None
    }
}

/// The default [`LiveGames`] until a lobby exists: nobody has a live game, so shedding admits
/// no one (the behaviour before the lookup existed).
#[derive(Clone, Copy, Debug, Default)]
pub struct NoLiveGames;

impl LiveGames for NoLiveGames {
    fn has_live_game(&self, _user: u64) -> bool {
        false
    }
}

/// Everything a socket task needs; shared by all of them.
pub struct ConnCtx {
    pub limits: Limits,
    /// Caps of guest sockets (`[spectate]`).
    pub spectate: SpectateSection,
    pub auth: Arc<Auth>,
    pub registry: Arc<Registry>,
    /// Input queue of every game shard, indexed by shard.
    pub shards: Arc<[mpsc::Sender<Input>]>,
    pub metrics: Arc<Metrics>,
    pub admission: Arc<Admission>,
    pub live: Arc<dyn LiveGames>,
    /// The lobby's queue, set once the lobby task exists (`startup`). Without it (tests of the
    /// socket layer alone) lobby frames are ignored.
    pub lobby: OnceLock<LobbyHandle>,
}

impl ConnCtx {
    /// Bans `user` until `until_ms` (Unix milliseconds, `u64::MAX` for good): tickets and resume
    /// tokens of the user are refused from now on (4403) and every socket they hold is closed
    /// with 4403. An `until_ms` in the past lifts the ban. Returns how many sockets were told to
    /// close. This is what the admin route of slice 7 calls.
    pub fn revoke_user(&self, user: u64, until_ms: u64) -> Result<usize, RevocationsFull> {
        let now = unix_ms();
        self.auth.revocations().revoke(user, until_ms, now)?;
        Ok(if until_ms > now {
            self.registry.close_user(user, CloseReason::Revoked)
        } else {
            0
        })
    }

    /// Lifts the ban of `user`; whether there was one.
    pub fn clear_revocation(&self, user: u64) -> bool {
        self.auth.revocations().clear(user)
    }
}

/// A connection's slot in the admission counts, plus the handshake gauge.
pub struct Guard {
    admitted: Admitted,
    metrics: Arc<Metrics>,
}

impl Guard {
    pub fn new(admitted: Admitted, metrics: Arc<Metrics>) -> Self {
        metrics::inc(&metrics.handshaking);
        Self { admitted, metrics }
    }

    /// The salted key of the connection's network.
    pub fn net(&self) -> u64 {
        self.admitted.net()
    }

    /// The salted key of the connection's address for the same-network rule of rated pools.
    pub fn pairing_key(&self) -> u64 {
        self.admitted.pairing_key()
    }

    /// Counts the connection as a guest socket (`Admission::admit_guest`).
    pub fn admit_guest(&mut self, admission: &Admission) -> Result<(), Refusal> {
        admission.admit_guest(&mut self.admitted)
    }

    /// Counts the connection as a plain HTTP connection (`Admission::admit_http`).
    pub fn admit_http(&mut self, admission: &Admission) -> Result<(), Refusal> {
        admission.admit_http(&mut self.admitted)
    }

    /// The connection upgrades: it no longer counts as a plain HTTP connection.
    pub fn end_http(&mut self) {
        self.admitted.end_http();
    }

    /// The upgrade is complete, or the request of a plain HTTP connection is read: the
    /// handshake budget is free again.
    pub fn finish_handshake(&mut self) {
        if self.admitted.finish_handshake() {
            metrics::dec(&self.metrics.handshaking);
        }
    }
}

impl Drop for Guard {
    fn drop(&mut self) {
        self.finish_handshake();
    }
}

/// The first frame of a socket.
#[derive(Debug, PartialEq, Eq)]
pub enum AuthFrame<'a> {
    Ticket(&'a str),
    Resume(&'a str),
}

#[derive(Deserialize)]
struct AuthEnvelope<'a> {
    t: &'a str,
    #[serde(borrow)]
    d: AuthBody<'a>,
}

#[derive(Deserialize)]
struct AuthBody<'a> {
    ticket: Option<&'a str>,
    resume: Option<&'a str>,
}

/// `{"t":"auth","d":{"ticket":"v4.public..."}}` or `{"t":"auth","d":{"resume":"r1...."}}`.
/// Exactly one of the two; other fields are ignored (and never read as identity).
pub fn parse_auth_frame(text: &str) -> Option<AuthFrame<'_>> {
    let env: AuthEnvelope = serde_json::from_str(text).ok()?;
    if env.t != "auth" {
        return None;
    }
    match (env.d.ticket, env.d.resume) {
        (Some(ticket), None) => Some(AuthFrame::Ticket(ticket)),
        (None, Some(resume)) => Some(AuthFrame::Resume(resume)),
        _ => None,
    }
}

/// What a parsed client frame asks of the connection layer.
#[derive(Debug)]
enum Routed {
    Nothing,
    /// `p`: answer with `n`.
    Heartbeat,
    /// A game command for a game this socket holds no handle to: `err gone` for that game id.
    Gone([u8; 8]),
    /// A `sub` beyond [`MAX_SUBS`]: `err capacity` for that game id.
    TooManySubs([u8; 8]),
    /// A seek, challenge or accept for the lobby task.
    Lobby(LobbyRequest),
    /// Send `input` to `shard`; forget the cached handle of `forget` first.
    Shard {
        shard: usize,
        input: Input,
        forget: Option<u64>,
    },
}

/// A lobby frame, before the socket adds who sent it.
#[derive(Debug)]
enum LobbyRequest {
    Seek(Req),
    SeekCancel,
    Challenge { to: Option<u64>, req: Req },
    Accept([u8; 16]),
    RematchOffer(u64),
    RematchAccept(u64),
    RematchDecline(u64),
}

/// The facts about a socket that frame routing needs. `user` is the verified identity (`None`
/// for a guest); `subs` are the games the socket is subscribed to, at most `max_subs`.
struct RouteCtx<'a> {
    conn: ConnRef,
    user: Option<u64>,
    rtt_cs: Option<u32>,
    recv_cs: u64,
    shard_count: u32,
    subs: &'a [u64],
    max_subs: usize,
}

/// The frames a guest may send: the heartbeat, watching and resynchronising. `Ignored` (chat,
/// another topic, an unknown type) is ignored as for any socket.
fn guest_may_send(frame: &ClientFrame) -> bool {
    matches!(
        frame,
        ClientFrame::Ping
            | ClientFrame::SubGame { .. }
            | ClientFrame::UnsubGame { .. }
            | ClientFrame::Resync { .. }
            | ClientFrame::Ignored
    )
}

/// Maps a validated client frame to the shard input it stands for. Pure: `handle` looks a
/// game up in the socket's handle cache. The user of a subscription is always `ctx.user`; no
/// field of the frame can name another.
fn route(frame: ClientFrame, ctx: &RouteCtx, handle: impl Fn(u64) -> Option<GameHandle>) -> Routed {
    let conn = ctx.conn;
    let with_handle = |game: GameId, build: &dyn Fn(GameHandle) -> Input| match handle(game.get()) {
        Some(h) => Routed::Shard {
            shard: usize::from(h.shard),
            input: build(h),
            forget: None,
        },
        None => Routed::Gone(game.encode()),
    };
    match frame {
        ClientFrame::Ping => Routed::Heartbeat,
        ClientFrame::Ignored => Routed::Nothing,
        ClientFrame::SubGame { game } => {
            // Subscribing again to a game already held (a resubscribe for a fresh `full`) is
            // free; a new one beyond the cap is refused here, before it costs a shard anything.
            if ctx.subs.len() >= ctx.max_subs && !ctx.subs.contains(&game.get()) {
                Routed::TooManySubs(game.encode())
            } else {
                Routed::Shard {
                    shard: shard_of(game.get(), ctx.shard_count) as usize,
                    input: Input::Subscribe {
                        conn,
                        game_id: game.get(),
                        user: ctx.user,
                        guest: ctx.user.is_none(),
                    },
                    forget: None,
                }
            }
        }
        ClientFrame::UnsubGame { game } => match handle(game.get()) {
            Some(h) => Routed::Shard {
                shard: usize::from(h.shard),
                input: Input::Unsubscribe { conn, game: h },
                forget: Some(game.get()),
            },
            // The cache forgot the handle but the shard may still hold the subscription: a
            // client can always leave a game, so ask by id.
            None if ctx.subs.contains(&game.get()) => Routed::Shard {
                shard: shard_of(game.get(), ctx.shard_count) as usize,
                input: Input::UnsubscribeId {
                    conn,
                    game_id: game.get(),
                },
                forget: Some(game.get()),
            },
            None => Routed::Nothing,
        },
        ClientFrame::Move {
            game,
            uci,
            lag_cs,
            v,
        } => with_handle(game, &|h| {
            Input::Move(MoveIn {
                conn,
                game: h,
                mv: MoveSpec::Uci(uci),
                recv_cs: ctx.recv_cs,
                lag_claim_cs: lag_cs,
                server_rtt_cs: ctx.rtt_cs,
                expected_v: v,
            })
        }),
        ClientFrame::Act { game, action } => with_handle(game, &|h| Input::Act {
            conn,
            game: h,
            action,
        }),
        ClientFrame::Resync { game, v } => {
            with_handle(game, &|h| Input::Resync { conn, game: h, v })
        }
        ClientFrame::Seek { t, i, rated, col } => {
            Routed::Lobby(LobbyRequest::Seek(Req { t, i, rated, col }))
        }
        ClientFrame::SeekCancel => Routed::Lobby(LobbyRequest::SeekCancel),
        ClientFrame::Challenge {
            to,
            t,
            i,
            rated,
            col,
        } => Routed::Lobby(LobbyRequest::Challenge {
            to,
            req: Req { t, i, rated, col },
        }),
        ClientFrame::ChallengeAccept { token } => Routed::Lobby(LobbyRequest::Accept(token)),
        ClientFrame::RematchOffer { game } => Routed::Lobby(LobbyRequest::RematchOffer(game.get())),
        ClientFrame::RematchAccept { game } => {
            Routed::Lobby(LobbyRequest::RematchAccept(game.get()))
        }
        ClientFrame::RematchDecline { game } => {
            Routed::Lobby(LobbyRequest::RematchDecline(game.get()))
        }
    }
}

/// Runs a socket from the completed upgrade to its end.
pub async fn run(ctx: Arc<ConnCtx>, mut ws: WebSocket, mut guard: Guard) {
    guard.finish_handshake();
    metrics::inc(&ctx.metrics.upgrades_total);
    let reason = match authenticate(&ctx, &mut ws).await {
        Ok(session) => serve(&ctx, &mut ws, Role::Player(session), guard.pairing_key()).await,
        Err(reason) => reason,
    };
    ctx.metrics.closed(reason);
    finish(ws, reason, ctx.limits.retry_after_s).await;
}

/// Runs a guest socket (`GET /watch`) from the completed upgrade to its end. `guard` was counted
/// as a guest (`Admission::admit_guest`) before the upgrade and holds its slots until the end.
pub async fn run_guest(ctx: Arc<ConnCtx>, mut ws: WebSocket, mut guard: Guard) {
    guard.finish_handshake();
    metrics::inc(&ctx.metrics.upgrades_total);
    let reason = if ctx.admission.is_draining() {
        ctx.metrics.refused(Refusal::Draining);
        CloseReason::Overloaded
    } else {
        serve(&ctx, &mut ws, Role::Guest, 0).await
    };
    ctx.metrics.closed(reason);
    finish(ws, reason, ctx.limits.retry_after_s).await;
}

/// Who a socket is.
enum Role {
    /// Authenticated by a ticket or a resume token.
    Player(Session),
    /// A watcher on `/watch` without an identity.
    Guest,
}

impl Role {
    fn user(&self) -> Option<u64> {
        match self {
            Role::Player(session) => Some(session.identity.user),
            Role::Guest => None,
        }
    }

    fn is_guest(&self) -> bool {
        matches!(self, Role::Guest)
    }
}

/// What the client is told for a failed authentication. Nearly every failure is the same
/// `AuthFailed` (4401), so the client learns nothing about which check failed; the metrics
/// label says. Two are different on purpose: a full replay set is the server's problem, not the
/// ticket's (4503, try again), and a deny-listed user needs to know that a new ticket will not
/// help (4403).
fn reject(ctx: &ConnCtx, why: Reject) -> CloseReason {
    ctx.metrics.rejected(why);
    match why {
        Reject::ReplayFull => CloseReason::Overloaded,
        Reject::Revoked => CloseReason::Revoked,
        _ => CloseReason::AuthFailed,
    }
}

/// Waits for the auth frame and verifies it. While the server **sheds** load the decision comes
/// after the check, not before: a user who holds a live game (a resume reconnect) is admitted,
/// everyone else gets 4503. Draining refuses everyone at once.
async fn authenticate(ctx: &ConnCtx, ws: &mut WebSocket) -> Result<Session, CloseReason> {
    if ctx.admission.is_draining() {
        ctx.metrics.refused(Refusal::Draining);
        return Err(CloseReason::Overloaded);
    }
    let deadline = tokio::time::Instant::now() + ctx.limits.first_frame_timeout();
    let text = loop {
        match timeout_at(deadline, ws.recv()).await {
            Err(_) => return Err(reject(ctx, Reject::NoFrame)),
            Ok(None | Some(Ok(Message::Close(_)))) => return Err(CloseReason::PeerClosed),
            Ok(Some(Err(_))) => return Err(CloseReason::BadFrame),
            Ok(Some(Ok(Message::Text(text)))) => break text,
            Ok(Some(Ok(Message::Binary(_)))) => return Err(reject(ctx, Reject::BadFrame)),
            Ok(Some(Ok(Message::Ping(_) | Message::Pong(_)))) => {}
        }
    };
    let now = unix_ms();
    let verified = match parse_auth_frame(text.as_str()) {
        None => return Err(reject(ctx, Reject::BadFrame)),
        Some(AuthFrame::Ticket(ticket)) => ctx
            .auth
            .verify_ticket(ticket, now)
            .map(|identity| Session {
                identity,
                born_ms: now,
            })
            .inspect(|_| metrics::inc(&ctx.metrics.auth_ticket_total)),
        Some(AuthFrame::Resume(token)) => ctx
            .auth
            .verify_resume(token, now)
            .inspect(|_| metrics::inc(&ctx.metrics.auth_resume_total)),
    };
    let session = verified.map_err(|why| reject(ctx, why))?;
    if ctx.admission.is_shedding() {
        if !ctx.live.has_live_game(session.identity.user) {
            ctx.metrics.refused(Refusal::Shed);
            return Err(CloseReason::Overloaded);
        }
        metrics::inc(&ctx.metrics.shed_admitted_total);
    }
    Ok(session)
}

/// The registered phase of a player or a guest. Always ends with the socket removed from the
/// registry and `ConnGone` sent to the shards it used.
async fn serve(
    ctx: &Arc<ConnCtx>,
    ws: &mut WebSocket,
    role: Role,
    pairing_key: u64,
) -> CloseReason {
    let Registration {
        conn,
        mut rx,
        shared,
        evicted: _,
    } = match role.user() {
        Some(user) => ctx.registry.register(user),
        None => ctx.registry.register_guest(),
    };
    let guest = role.is_guest();
    metrics::inc(Cleanup::gauge(ctx, guest));
    let cleanup = Cleanup {
        ctx: Arc::clone(ctx),
        conn,
        shared: Arc::clone(&shared),
        touched: ShardSet::default(),
        guest,
        done: false,
    };
    // A socket that finished authenticating while the server started to drain would miss both
    // the `reconnect` broadcast and the close-all.
    if ctx.admission.is_draining() {
        shared.request_close(CloseReason::Overloaded);
    }
    // Likewise a ban that landed between the check of the ticket and the registration.
    if role
        .user()
        .is_some_and(|user| ctx.auth.revocations().is_revoked(user, unix_ms()))
    {
        shared.request_close(CloseReason::Revoked);
    }
    let bucket = if guest {
        TokenBucket::new(
            ctx.spectate.guest_msg_per_s,
            ctx.spectate.guest_msg_burst,
            0,
        )
    } else {
        TokenBucket::new(ctx.limits.msg_per_s, ctx.limits.msg_burst, 0)
    };
    let mut live = Live {
        ctx,
        conn,
        shared,
        role,
        bucket,
        started: Instant::now(),
        cleanup,
        subs: Vec::new(),
        rtt_cs: None,
        probe: None,
        probe_seq: 0,
        resume_issued_ms: 0,
        pairing_key,
        buf: BytesMut::with_capacity(512),
    };
    let reason = live.run(ws, &mut rx).await;
    live.cleanup.finish().await;
    reason
}

/// What a socket leaves behind when it ends: its registry entry (no new frames for a socket
/// that is going away), the `sockets` gauge, and `ConnGone` to every shard it spoke to or was
/// bound to a game on. [`Cleanup::finish`] does it in order, awaiting the shard queues. If the
/// task ends any other way (a panic, a cancelled task) `drop` does the same without awaiting, so
/// the registry never keeps an entry whose task is gone.
struct Cleanup {
    ctx: Arc<ConnCtx>,
    conn: ConnRef,
    shared: Arc<ConnShared>,
    /// Shards the socket sent to.
    touched: ShardSet,
    /// A guest socket (its own gauge).
    guest: bool,
    done: bool,
}

impl Cleanup {
    /// The socket gauge of a player or a guest.
    fn gauge(ctx: &ConnCtx, guest: bool) -> &std::sync::atomic::AtomicU64 {
        if guest {
            &ctx.metrics.guest_sockets
        } else {
            &ctx.metrics.sockets
        }
    }

    /// Removes the socket and returns the shards that must hear `ConnGone`.
    fn remove(&mut self) -> ShardSet {
        self.done = true;
        self.ctx.registry.remove(self.conn);
        metrics::dec(Self::gauge(&self.ctx, self.guest));
        let mut shards = std::mem::take(&mut self.touched);
        self.shared.collect_bound_shards(&mut shards);
        shards
    }

    async fn finish(&mut self) {
        let ctx = Arc::clone(&self.ctx);
        for shard in self.remove().iter() {
            if let Some(tx) = ctx.shards.get(shard) {
                let _ = tx.send(Input::ConnGone { conn: self.conn }).await;
            }
        }
    }
}

impl Drop for Cleanup {
    fn drop(&mut self) {
        if self.done {
            return;
        }
        if std::thread::panicking() {
            metrics::inc(&self.ctx.metrics.task_panics_total);
        }
        let ctx = Arc::clone(&self.ctx);
        for shard in self.remove().iter() {
            let Some(tx) = ctx.shards.get(shard) else {
                continue;
            };
            let gone = Input::ConnGone { conn: self.conn };
            if let Err(TrySendError::Full(gone)) = tx.try_send(gone)
                && let Ok(runtime) = tokio::runtime::Handle::try_current()
            {
                let tx = tx.clone();
                runtime.spawn(async move {
                    let _ = tx.send(gone).await;
                });
            }
        }
    }
}

struct Live<'a> {
    ctx: &'a Arc<ConnCtx>,
    conn: ConnRef,
    shared: Arc<ConnShared>,
    role: Role,
    bucket: TokenBucket,
    started: Instant,
    cleanup: Cleanup,
    /// Games the socket subscribed to and has not left, at most [`MAX_SUBS`] (`guest_subs` for
    /// a guest).
    subs: Vec<u64>,
    /// Smoothed server-measured round trip in centiseconds (WebSocket ping/pong).
    rtt_cs: Option<u32>,
    probe: Option<(u64, Instant)>,
    probe_seq: u64,
    resume_issued_ms: u64,
    /// The salted key of the socket's address (`Guard::pairing_key`; 0 for a guest).
    pairing_key: u64,
    buf: BytesMut,
}

impl Live<'_> {
    async fn run(&mut self, ws: &mut WebSocket, rx: &mut mpsc::Receiver<Bytes>) -> CloseReason {
        if let Err(reason) = self.send_hello(ws).await {
            return reason;
        }
        // A guest makes no moves: its round trip is never needed.
        if !self.role.is_guest()
            && let Err(reason) = self.send_probe(ws).await
        {
            return reason;
        }
        let shared = Arc::clone(&self.shared);
        loop {
            tokio::select! {
                biased;
                reason = shared.closed() => return reason,
                inbound = ws.recv() => {
                    let recv_cs = mono_now_cs();
                    let result = match inbound {
                        None => Err(CloseReason::PeerClosed),
                        Some(Err(_)) => Err(CloseReason::BadFrame),
                        Some(Ok(msg)) => self.on_message(ws, msg, recv_cs).await,
                    };
                    if let Err(reason) = result {
                        return reason;
                    }
                }
                queued = rx.recv() => match queued {
                    Some(frame) => {
                        self.shared.frame_taken(frame.len());
                        if let Err(reason) = self.send_text(ws, frame).await {
                            return reason;
                        }
                    }
                    None => return CloseReason::ShardGone,
                },
            }
        }
    }

    async fn send_hello(&mut self, ws: &mut WebSocket) -> Result<(), CloseReason> {
        let now = unix_ms();
        let Role::Player(session) = &self.role else {
            let limits = &self.ctx.limits;
            wire::write_guest_hello(
                &mut self.buf,
                now,
                limits.heartbeat_ms,
                limits.idle_timeout_ms,
            );
            return self.flush_buf(ws).await;
        };
        let resume = self.ctx.auth.issue_resume(session, now);
        self.resume_issued_ms = now;
        let identity = &session.identity;
        wire::write_hello(
            &mut self.buf,
            &HelloView {
                user: identity.user,
                name: &identity.name,
                resume: resume.as_ref().map(|r| (r.token.as_str(), r.expires_ms)),
                ts_ms: now,
                heartbeat_ms: self.ctx.limits.heartbeat_ms,
                idle_ms: self.ctx.limits.idle_timeout_ms,
                game: self
                    .ctx
                    .live
                    .live_game(identity.user)
                    .and_then(GameId::new)
                    .map(GameId::encode),
            },
        );
        self.flush_buf(ws).await
    }

    async fn flush_buf(&mut self, ws: &mut WebSocket) -> Result<(), CloseReason> {
        let frame = self.buf.split().freeze();
        self.send_text(ws, frame).await
    }

    /// Writes one text frame, bounded by the write timeout and interrupted by a close request.
    async fn send_text(&self, ws: &mut WebSocket, frame: Bytes) -> Result<(), CloseReason> {
        let text = Utf8Bytes::try_from(frame).map_err(|_| CloseReason::WriteFailed)?;
        self.send(ws, Message::Text(text)).await
    }

    async fn send(&self, ws: &mut WebSocket, msg: Message) -> Result<(), CloseReason> {
        tokio::select! {
            sent = timeout(self.ctx.limits.write_timeout(), ws.send(msg)) => match sent {
                Ok(Ok(())) => {
                    metrics::inc(&self.ctx.metrics.frames_out_total);
                    Ok(())
                }
                _ => Err(CloseReason::WriteFailed),
            },
            reason = self.shared.closed() => Err(reason),
        }
    }

    async fn on_message(
        &mut self,
        ws: &mut WebSocket,
        msg: Message,
        recv_cs: u64,
    ) -> Result<(), CloseReason> {
        self.shared.touch(self.ctx.registry.now_s());
        // Every inbound message costs a token, control frames included: a client cannot make
        // the server work by flooding pings.
        if !matches!(msg, Message::Close(_)) {
            let elapsed_ms = u64::try_from(self.started.elapsed().as_millis()).unwrap_or(u64::MAX);
            if !self.bucket.allow(elapsed_ms) {
                return Err(CloseReason::RateLimited);
            }
        }
        match msg {
            Message::Text(text) => {
                metrics::inc(&self.ctx.metrics.frames_in_total);
                self.on_text(ws, text.as_str(), recv_cs).await
            }
            Message::Binary(_) => Err(CloseReason::BadFrame),
            Message::Ping(_) => Ok(()),
            Message::Pong(payload) => {
                self.on_pong(&payload);
                Ok(())
            }
            Message::Close(_) => Err(CloseReason::PeerClosed),
        }
    }

    async fn on_text(
        &mut self,
        ws: &mut WebSocket,
        text: &str,
        recv_cs: u64,
    ) -> Result<(), CloseReason> {
        let frame = parse_client(text).map_err(|_| CloseReason::BadFrame)?;
        let guest = self.role.is_guest();
        if guest && !guest_may_send(&frame) {
            return Err(CloseReason::BadFrame);
        }
        // Subscriptions answered without a seat (an archived result, `gone`, `busy`) do not count.
        for released in self.shared.take_released() {
            self.subs.retain(|&g| g != released);
        }
        let routed = {
            let ctx = RouteCtx {
                conn: self.conn,
                user: self.role.user(),
                rtt_cs: self.rtt_cs,
                recv_cs,
                shard_count: self.shard_count(),
                subs: &self.subs,
                max_subs: if guest {
                    self.ctx.spectate.guest_subs
                } else {
                    MAX_SUBS
                },
            };
            route(frame, &ctx, |game_id| self.shared.handle(game_id))
        };
        match routed {
            Routed::Nothing => Ok(()),
            Routed::Heartbeat => self.on_ping(ws).await,
            Routed::Gone(gid) => self.err_gone(ws, &gid).await,
            Routed::Lobby(request) => self.hand_to_lobby(ws, request).await,
            Routed::TooManySubs(gid) => {
                metrics::inc(&self.ctx.metrics.subs_refused_total);
                wire::write_err(&mut self.buf, Some(&gid), ErrCode::Capacity);
                self.flush_buf(ws).await
            }
            Routed::Shard {
                shard,
                input,
                forget,
            } => {
                if let Input::Subscribe { game_id, .. } = &input
                    && !self.subs.contains(game_id)
                {
                    self.subs.push(*game_id);
                }
                if let Some(game_id) = forget {
                    self.shared.forget(game_id);
                    self.subs.retain(|&g| g != game_id);
                }
                self.input(shard, input).await
            }
        }
    }

    /// Hands a lobby request to the lobby task without waiting. A full queue is `err busy`;
    /// without a lobby the frame is ignored like any unknown type.
    async fn hand_to_lobby(
        &mut self,
        ws: &mut WebSocket,
        request: LobbyRequest,
    ) -> Result<(), CloseReason> {
        let (Some(lobby), Role::Player(session)) = (self.ctx.lobby.get(), &self.role) else {
            return Ok(());
        };
        let identity = &session.identity;
        let who = Who {
            conn: self.conn,
            user: identity.user,
            name: Arc::clone(&identity.name),
            hint: identity.rating_hint,
            origin: Origin {
                addr: self.pairing_key,
                device: identity
                    .device
                    .as_ref()
                    .map_or(0, |d| self.ctx.admission.device_key(d.as_str())),
            },
        };
        let msg = match request {
            LobbyRequest::Seek(req) => LobbyMsg::Seek { who, req },
            LobbyRequest::SeekCancel => LobbyMsg::SeekCancel { who },
            LobbyRequest::Challenge { to, req } => LobbyMsg::Challenge { who, to, req },
            LobbyRequest::Accept(token) => LobbyMsg::Accept { who, token },
            LobbyRequest::RematchOffer(game) => LobbyMsg::RematchOffer { who, game },
            LobbyRequest::RematchAccept(game) => LobbyMsg::RematchAccept { who, game },
            LobbyRequest::RematchDecline(game) => LobbyMsg::RematchDecline { who, game },
        };
        if lobby.submit(msg) {
            return Ok(());
        }
        wire::write_err(&mut self.buf, None, ErrCode::Busy);
        self.flush_buf(ws).await
    }

    fn shard_count(&self) -> u32 {
        u32::try_from(self.ctx.shards.len()).unwrap_or(u32::MAX)
    }

    /// Queues `input` on a shard, waiting if its queue is full (the socket stops reading, so
    /// TCP pushes back on the sender). A close request (drain, 4409, a ban) ends the wait: a
    /// full shard queue never holds a socket that is being closed.
    async fn input(&mut self, shard: usize, input: Input) -> Result<(), CloseReason> {
        let ctx = self.ctx;
        let Some(tx) = ctx.shards.get(shard) else {
            return Err(CloseReason::ShardGone);
        };
        self.cleanup.touched.insert(shard);
        tokio::select! {
            sent = tx.send(input) => sent.map_err(|_| CloseReason::ShardGone),
            reason = self.shared.closed() => Err(reason),
        }
    }

    /// A command for a game this socket holds no handle to: answered here, the shard never
    /// hears of it. The client resubscribes.
    async fn err_gone(&mut self, ws: &mut WebSocket, gid: &[u8; 8]) -> Result<(), CloseReason> {
        metrics::inc(&self.ctx.metrics.gone_errs_total);
        wire::write_err(&mut self.buf, Some(gid), ErrCode::Gone);
        self.flush_buf(ws).await
    }

    /// Heartbeat: answer with `n`, refresh the resume token when it is old, probe the round
    /// trip while in a game (or while it is unknown).
    async fn on_ping(&mut self, ws: &mut WebSocket) -> Result<(), CloseReason> {
        metrics::inc(&self.ctx.metrics.pings_total);
        let now = unix_ms();
        let fresh = match &self.role {
            Role::Player(session)
                if now.saturating_sub(self.resume_issued_ms)
                    >= self.ctx.auth.resume_refresh_ms() =>
            {
                self.ctx.auth.issue_resume(session, now)
            }
            _ => None,
        };
        if fresh.is_some() {
            self.resume_issued_ms = now;
        }
        wire::write_pong(
            &mut self.buf,
            now,
            fresh.as_ref().map(|r| (r.token.as_str(), r.expires_ms)),
        );
        self.flush_buf(ws).await?;
        let probe_free = self
            .probe
            .is_none_or(|(_, sent)| sent.elapsed() > PROBE_TIMEOUT);
        if probe_free && !self.role.is_guest() && (self.rtt_cs.is_none() || self.shared.in_game()) {
            self.send_probe(ws).await?;
        }
        Ok(())
    }

    /// A WebSocket ping carrying a sequence number; the pong's arrival time is the RTT. The
    /// echo is matched against the sequence kept here, so a client cannot claim a longer RTT.
    async fn send_probe(&mut self, ws: &mut WebSocket) -> Result<(), CloseReason> {
        self.probe_seq += 1;
        let payload = Bytes::copy_from_slice(&self.probe_seq.to_be_bytes());
        self.probe = Some((self.probe_seq, Instant::now()));
        self.send(ws, Message::Ping(payload)).await
    }

    fn on_pong(&mut self, payload: &[u8]) {
        let Some((seq, sent)) = self.probe else {
            return;
        };
        if payload != seq.to_be_bytes() {
            return;
        }
        self.probe = None;
        let sample = u32::try_from(sent.elapsed().as_millis() / 10).unwrap_or(u32::MAX);
        self.rtt_cs = Some(match self.rtt_cs {
            None => sample,
            Some(old) => (old.saturating_mul(3).saturating_add(sample)).div_ceil(4),
        });
    }
}

/// Sends the close frame (when the reason has a code) and waits briefly for the peer's reply, so
/// the code is delivered before the TCP connection goes away.
async fn finish(mut ws: WebSocket, reason: CloseReason, retry_after_s: u32) {
    let Some(code) = reason.code() else {
        return;
    };
    let frame = CloseFrame {
        code,
        reason: Utf8Bytes::from(reason.text(retry_after_s)),
    };
    let _ = timeout(CLOSE_WAIT, async {
        if ws.send(Message::Close(Some(frame))).await.is_err() {
            return;
        }
        while let Some(Ok(msg)) = ws.recv().await {
            if matches!(msg, Message::Close(_)) {
                break;
            }
        }
    })
    .await;
}

#[cfg(test)]
mod tests {
    use super::*;
    use proptest::prelude::*;

    #[test]
    fn auth_frame_forms() {
        assert_eq!(
            parse_auth_frame(r#"{"t":"auth","d":{"ticket":"v4.public.x"}}"#),
            Some(AuthFrame::Ticket("v4.public.x"))
        );
        assert_eq!(
            parse_auth_frame(r#"{"t":"auth","d":{"resume":"r1.ab"}}"#),
            Some(AuthFrame::Resume("r1.ab"))
        );
        // Extra fields are ignored and never read as identity.
        assert_eq!(
            parse_auth_frame(
                r#"{"t":"auth","d":{"ticket":"t","sub":"1","user":1,"u":"1"},"user":2}"#
            ),
            Some(AuthFrame::Ticket("t"))
        );
        for bad in [
            "",
            "null",
            "[]",
            r#"{"t":"auth"}"#,
            r#"{"t":"auth","d":{}}"#,
            r#"{"t":"auth","d":{"ticket":"a","resume":"b"}}"#,
            r#"{"t":"auth","d":{"ticket":5}}"#,
            r#"{"t":"sub","d":{"ticket":"a"}}"#,
            r#"{"t":"move","d":{"g":"0000000a","u":"e2e4"}}"#,
            r#"{"t":"auth","d":{"ticket":"a"}} trailing"#,
        ] {
            assert_eq!(parse_auth_frame(bad), None, "{bad:?}");
        }
        // A type written with an escape sequence is not borrowed, so it is refused too.
        let escaped = format!(r#"{{"t":"au{}u0074h","d":{{"ticket":"a"}}}}"#, '\\');
        assert_eq!(parse_auth_frame(&escaped), None);
    }

    fn ctx() -> RouteCtx<'static> {
        RouteCtx {
            conn: ConnRef {
                idx: 5,
                generation: 2,
            },
            user: Some(77),
            rtt_cs: Some(9),
            recv_cs: 1234,
            shard_count: 8,
            subs: &[],
            max_subs: MAX_SUBS,
        }
    }

    fn game(text: &str) -> GameId {
        GameId::parse(text).unwrap()
    }

    fn handle_for(shard: u16) -> impl Fn(u64) -> Option<GameHandle> {
        move |_| {
            Some(GameHandle {
                shard,
                key: 3,
                generation: 4,
                game_id: 7,
            })
        }
    }

    #[test]
    fn routing_maps_frames_to_shard_inputs() {
        use crate::shard::Action;
        let g = game("0000000a");
        let c = ctx();
        // sub: shard by game id, user from the verified identity only
        let Routed::Shard {
            shard,
            input,
            forget,
        } = route(ClientFrame::SubGame { game: g }, &c, |_| None)
        else {
            panic!("sub routes to a shard");
        };
        assert_eq!(shard, shard_of(g.get(), 8) as usize);
        assert!(forget.is_none());
        let Input::Subscribe {
            conn,
            game_id,
            user,
            guest: false,
        } = input
        else {
            panic!("not a subscribe");
        };
        assert_eq!((conn, game_id, user), (c.conn, g.get(), Some(77)));

        // move: the handle's shard, the stamp, the claim and the measured RTT
        let uci = crate::shard::UciBuf::new("e2e4").unwrap();
        let frame = ClientFrame::Move {
            game: g,
            uci,
            lag_cs: Some(12),
            v: Some(3),
        };
        let Routed::Shard {
            shard,
            input: Input::Move(m),
            ..
        } = route(frame, &c, handle_for(6))
        else {
            panic!("move routes to a shard");
        };
        assert_eq!(shard, 6);
        assert_eq!(m.conn, c.conn);
        assert_eq!((m.game.shard, m.game.key, m.game.generation), (6, 3, 4));
        assert_eq!(m.mv, MoveSpec::Uci(uci));
        assert_eq!(
            (m.recv_cs, m.lag_claim_cs, m.server_rtt_cs, m.expected_v),
            (1234, Some(12), Some(9), Some(3))
        );

        // act and resync use the cached handle
        let act = ClientFrame::Act {
            game: g,
            action: Action::Resign,
        };
        assert!(matches!(
            route(act, &c, handle_for(2)),
            Routed::Shard {
                shard: 2,
                input: Input::Act {
                    action: Action::Resign,
                    ..
                },
                ..
            }
        ));
        let resync = ClientFrame::Resync { game: g, v: 9 };
        assert!(matches!(
            route(resync, &c, handle_for(1)),
            Routed::Shard {
                shard: 1,
                input: Input::Resync { v: 9, .. },
                ..
            }
        ));

        // unsub forgets the handle; unknown games are a no-op
        assert!(matches!(
            route(ClientFrame::UnsubGame { game: g }, &c, handle_for(4)),
            Routed::Shard { shard: 4, input: Input::Unsubscribe { .. }, forget: Some(id) } if id == g.get()
        ));
        assert!(matches!(
            route(ClientFrame::UnsubGame { game: g }, &c, |_| None),
            Routed::Nothing
        ));

        // commands without a handle never reach a shard
        for frame in [
            ClientFrame::Move {
                game: g,
                uci,
                lag_cs: None,
                v: None,
            },
            ClientFrame::Act {
                game: g,
                action: Action::Flag,
            },
            ClientFrame::Resync { game: g, v: 1 },
        ] {
            let Routed::Gone(gid) = route(frame, &c, |_| None) else {
                panic!("a command without a handle is answered here");
            };
            assert_eq!(&gid, b"0000000a");
        }
        assert!(matches!(
            route(ClientFrame::Ping, &c, |_| None),
            Routed::Heartbeat
        ));
        assert!(matches!(
            route(ClientFrame::Ignored, &c, |_| None),
            Routed::Nothing
        ));
    }

    #[test]
    fn a_client_cannot_name_the_seat_it_subscribes_as() {
        // Whatever the frame carries, parse then route yields the socket's own user.
        let c = ctx();
        let text =
            r#"{"t":"sub","d":{"k":"game","id":"0000000a","user":1,"u":"2","sub":"3","col":"b"}}"#;
        let frame = parse_client(text).unwrap();
        let Routed::Shard {
            input: Input::Subscribe { user, .. },
            ..
        } = route(frame, &c, |_| None)
        else {
            panic!("routes as a subscribe");
        };
        assert_eq!(user, c.user);
    }

    fn game_n(n: u64) -> GameId {
        GameId::new(n).unwrap()
    }

    #[test]
    fn a_socket_holds_at_most_sixteen_subscriptions_and_can_always_leave() {
        let held: Vec<u64> = (1..=MAX_SUBS as u64).collect();
        let at_cap = RouteCtx {
            subs: &held,
            ..ctx()
        };
        let sub = |n: u64| ClientFrame::SubGame { game: game_n(n) };
        // A new game beyond the cap is refused here, before any shard hears of it.
        let Routed::TooManySubs(gid) = route(sub(17), &at_cap, |_| None) else {
            panic!("the seventeenth subscription is refused");
        };
        assert_eq!(gid, game_n(17).encode());
        // A game already held may be subscribed again (a fresh `full`).
        assert!(matches!(
            route(sub(10), &at_cap, |_| None),
            Routed::Shard {
                input: Input::Subscribe { .. },
                ..
            }
        ));
        // Below the cap a new game is fine.
        let few = RouteCtx {
            subs: &held[..3],
            ..ctx()
        };
        assert!(matches!(
            route(sub(17), &few, |_| None),
            Routed::Shard {
                input: Input::Subscribe { .. },
                ..
            }
        ));
        // Leaving works without the cached handle, by id, as long as the subscription is held
        // (the cache forgets old handles; the shard still holds the seat).
        let holding = RouteCtx {
            subs: &held,
            ..ctx()
        };
        let Routed::Shard {
            shard,
            input: Input::UnsubscribeId { conn, game_id },
            forget: Some(forgotten),
        } = route(
            ClientFrame::UnsubGame { game: game_n(10) },
            &holding,
            |_| None,
        )
        else {
            panic!("unsub without a handle goes by id");
        };
        assert_eq!(shard, shard_of(10, 8) as usize);
        assert_eq!((conn, game_id, forgotten), (ctx().conn, 10, 10));
        // Not subscribed and no handle: nothing to leave.
        assert!(matches!(
            route(
                ClientFrame::UnsubGame { game: game_n(99) },
                &holding,
                |_| None
            ),
            Routed::Nothing
        ));
    }

    #[test]
    fn a_guest_subscribes_as_a_guest_under_its_own_cap() {
        let held: Vec<u64> = (1..=4).collect();
        let guest = RouteCtx {
            user: None,
            subs: &held,
            max_subs: 4,
            ..ctx()
        };
        let sub = |n: u64| ClientFrame::SubGame { game: game_n(n) };
        let Routed::TooManySubs(gid) = route(sub(5), &guest, |_| None) else {
            panic!("the fifth subscription of a guest is refused");
        };
        assert_eq!(gid, game_n(5).encode());
        let Routed::Shard {
            input: Input::Subscribe { user, guest, .. },
            ..
        } = route(sub(3), &guest, |_| None)
        else {
            panic!("a held game may be subscribed again");
        };
        assert_eq!((user, guest), (None, true));
    }

    #[test]
    fn a_guest_may_only_ping_watch_and_resync() {
        let allowed = [
            r#"{"t":"p"}"#,
            r#"{"t":"sub","d":{"k":"game","id":"0000000a"}}"#,
            r#"{"t":"unsub","d":{"k":"game","id":"0000000a"}}"#,
            r#"{"t":"resync","d":{"g":"0000000a","v":3}}"#,
            r#"{"t":"sub","d":{"k":"lobby"}}"#,
            r#"{"t":"chat","d":{"text":"hi"}}"#,
            r#"{"t":"no-such-type","d":{}}"#,
        ];
        for text in allowed {
            assert!(guest_may_send(&parse_client(text).unwrap()), "{text}");
        }
        let refused = [
            r#"{"t":"move","d":{"g":"0000000a","u":"e2e4"}}"#,
            r#"{"t":"resign","d":{"g":"0000000a"}}"#,
            r#"{"t":"flag","d":{"g":"0000000a"}}"#,
            r#"{"t":"seek","d":{"t":300,"i":3,"rated":true}}"#,
            r#"{"t":"seek-cancel"}"#,
            r#"{"t":"challenge","d":{"t":300,"i":3,"rated":false}}"#,
            r#"{"t":"challenge-accept","d":{"token":"00112233445566778899aabbccddeeff"}}"#,
            r#"{"t":"rematch-offer","d":{"g":"0000000a"}}"#,
        ];
        for text in refused {
            let frame = parse_client(text).unwrap_or_else(|e| panic!("{text}: {e:?}"));
            assert!(!guest_may_send(&frame), "{text}");
        }
    }

    #[test]
    fn lobby_frames_route_to_the_lobby_with_the_sockets_own_identity() {
        use arena_core::pairing::ColorPref;
        let seek = ClientFrame::Seek {
            t: 300,
            i: 3,
            rated: true,
            col: ColorPref::Black,
        };
        let Routed::Lobby(LobbyRequest::Seek(req)) = route(seek, &ctx(), |_| None) else {
            panic!("a seek goes to the lobby");
        };
        assert_eq!(
            (req.t, req.i, req.rated, req.col),
            (300, 3, true, ColorPref::Black)
        );
        assert!(matches!(
            route(ClientFrame::SeekCancel, &ctx(), |_| None),
            Routed::Lobby(LobbyRequest::SeekCancel)
        ));
        let challenge = ClientFrame::Challenge {
            to: Some(5),
            t: 60,
            i: 0,
            rated: false,
            col: ColorPref::Random,
        };
        assert!(matches!(
            route(challenge, &ctx(), |_| None),
            Routed::Lobby(LobbyRequest::Challenge { to: Some(5), .. })
        ));
        assert!(matches!(
            route(ClientFrame::ChallengeAccept { token: [7; 16] }, &ctx(), |_| None),
            Routed::Lobby(LobbyRequest::Accept(t)) if t == [7; 16]
        ));
        let game = GameId::new(42).unwrap();
        assert!(matches!(
            route(ClientFrame::RematchOffer { game }, &ctx(), |_| None),
            Routed::Lobby(LobbyRequest::RematchOffer(42))
        ));
        assert!(matches!(
            route(ClientFrame::RematchAccept { game }, &ctx(), |_| None),
            Routed::Lobby(LobbyRequest::RematchAccept(42))
        ));
        assert!(matches!(
            route(ClientFrame::RematchDecline { game }, &ctx(), |_| None),
            Routed::Lobby(LobbyRequest::RematchDecline(42))
        ));
    }

    /// A connection context with no shards, for tests of the parts that need no socket.
    fn test_ctx() -> ConnCtx {
        let (_, public) = crate::auth::TicketSigner::generate("k").unwrap();
        let mut ring = crate::auth::Keyring::new();
        ring.insert("k", &public).unwrap();
        let config = crate::config::Config::default();
        ConnCtx {
            limits: config.limits.clone(),
            spectate: config.spectate.clone(),
            auth: Arc::new(Auth::new(
                ring,
                crate::auth::ResumeKeys::new(vec![1; 32], None).unwrap(),
                0,
                &config.auth,
            )),
            registry: Arc::new(Registry::new(4, 4, 1 << 20, 4)),
            shards: Arc::from(Vec::new()),
            metrics: Arc::new(Metrics::default()),
            admission: Admission::new(&config.limits),
            live: Arc::new(NoLiveGames),
            lobby: OnceLock::new(),
        }
    }

    /// A socket as `serve` leaves it just after the registration: a `Live` with nothing to
    /// run against, over shards whose queues the test owns.
    fn test_live(
        ctx: &Arc<ConnCtx>,
        user: u64,
    ) -> (Live<'_>, Arc<ConnShared>, mpsc::Receiver<Bytes>) {
        let Registration {
            conn, rx, shared, ..
        } = ctx.registry.register(user);
        metrics::inc(&ctx.metrics.sockets);
        let cleanup = Cleanup {
            ctx: Arc::clone(ctx),
            conn,
            shared: Arc::clone(&shared),
            touched: ShardSet::default(),
            guest: false,
            done: false,
        };
        let live = Live {
            ctx,
            conn,
            shared: Arc::clone(&shared),
            role: Role::Player(Session {
                identity: crate::auth::Identity {
                    user,
                    name: "t".into(),
                    rating_hint: 1500,
                    device: None,
                },
                born_ms: 0,
            }),
            bucket: TokenBucket::new(20, 40, 0),
            started: Instant::now(),
            cleanup,
            subs: Vec::new(),
            rtt_cs: None,
            probe: None,
            probe_seq: 0,
            resume_issued_ms: 0,
            pairing_key: 0,
            buf: BytesMut::new(),
        };
        (live, shared, rx)
    }

    fn ctx_with_shards(queue: usize, count: usize) -> (Arc<ConnCtx>, Vec<mpsc::Receiver<Input>>) {
        let mut ctx = test_ctx();
        let (senders, receivers): (Vec<_>, Vec<_>) =
            (0..count).map(|_| mpsc::channel(queue)).unzip();
        ctx.shards = senders.into();
        (Arc::new(ctx), receivers)
    }

    fn gone_for(rx: &mut mpsc::Receiver<Input>) -> Option<ConnRef> {
        match rx.try_recv() {
            Ok(Input::ConnGone { conn }) => Some(conn),
            _ => None,
        }
    }

    #[tokio::test]
    async fn a_dropped_socket_task_still_leaves_the_registry_and_tells_its_shards() {
        let (ctx, mut shards) = ctx_with_shards(4, 3);
        let (mut live, shared, _rx) = test_live(&ctx, 7);
        let conn = live.conn;
        // The socket wrote to shard 0, and a lobby bound a game on shard 2 to it without the
        // socket ever writing there.
        live.cleanup.touched.insert(0);
        ctx.registry.bind(
            conn,
            9,
            GameHandle {
                shard: 2,
                key: 0,
                generation: 1,
                game_id: 9,
            },
        );
        assert_eq!(ctx.registry.len(), 1);
        // The task dies by a panic: nothing awaits, the guard's `drop` does the cleanup.
        let panicked = std::panic::catch_unwind(std::panic::AssertUnwindSafe(move || {
            let _live = live;
            panic!("a bug in a socket task");
        }));
        assert!(panicked.is_err());
        assert!(ctx.registry.is_empty(), "no leaked registry entry");
        assert_eq!(metrics::get(&ctx.metrics.sockets), 0);
        assert_eq!(metrics::get(&ctx.metrics.task_panics_total), 1);
        assert_eq!(gone_for(&mut shards[0]), Some(conn));
        assert_eq!(
            gone_for(&mut shards[2]),
            Some(conn),
            "bound but never written to"
        );
        assert_eq!(
            gone_for(&mut shards[1]),
            None,
            "a shard it never met hears nothing"
        );
        drop(shared);
    }

    #[tokio::test]
    async fn a_shard_queue_that_is_full_still_hears_of_the_end_of_a_dropped_socket() {
        let (ctx, mut shards) = ctx_with_shards(1, 1);
        let (mut live, _shared, _rx) = test_live(&ctx, 7);
        let conn = live.conn;
        live.cleanup.touched.insert(0);
        // The shard's queue is full, so the best-effort send of `drop` cannot be immediate.
        ctx.shards[0].try_send(Input::Tick).unwrap();
        drop(live);
        assert!(ctx.registry.is_empty());
        assert!(matches!(shards[0].recv().await, Some(Input::Tick)));
        let late = timeout(Duration::from_secs(2), shards[0].recv())
            .await
            .expect("the spawned send completes once there is room");
        assert!(matches!(late, Some(Input::ConnGone { conn: c }) if c == conn));
    }

    #[tokio::test]
    async fn a_normal_end_awaits_the_shards_and_is_not_repeated_by_drop() {
        let (ctx, mut shards) = ctx_with_shards(4, 2);
        let (mut live, _shared, _rx) = test_live(&ctx, 7);
        let conn = live.conn;
        live.cleanup.touched.insert(1);
        live.cleanup.finish().await;
        assert!(ctx.registry.is_empty());
        drop(live);
        assert_eq!(gone_for(&mut shards[1]), Some(conn));
        assert_eq!(gone_for(&mut shards[1]), None, "exactly one ConnGone");
        assert_eq!(metrics::get(&ctx.metrics.sockets), 0);
        assert_eq!(metrics::get(&ctx.metrics.task_panics_total), 0);
    }

    #[tokio::test]
    async fn a_close_request_ends_the_wait_on_a_full_shard_queue() {
        let (ctx, _shards) = ctx_with_shards(1, 1);
        ctx.shards[0].try_send(Input::Tick).unwrap();
        let (mut live, shared, _rx) = test_live(&ctx, 7);
        let mut sending = Box::pin(live.input(0, Input::Tick));
        tokio::select! {
            _ = &mut sending => panic!("the queue is full: the send must wait"),
            () = tokio::time::sleep(Duration::from_millis(50)) => {}
        }
        // A drain, a 4409 or a ban does not wait behind the shard.
        shared.request_close(CloseReason::Replaced);
        let result = timeout(Duration::from_secs(2), sending)
            .await
            .expect("the close request wakes the sender");
        assert_eq!(result, Err(CloseReason::Replaced));
    }

    #[test]
    fn replay_full_and_revoked_have_their_own_close_codes() {
        let c = test_ctx();
        assert_eq!(reject(&c, Reject::ReplayFull), CloseReason::Overloaded);
        assert_eq!(reject(&c, Reject::Revoked), CloseReason::Revoked);
        for plain in [
            Reject::Replay,
            Reject::Signature,
            Reject::Expired,
            Reject::ResumeMac,
        ] {
            assert_eq!(reject(&c, plain), CloseReason::AuthFailed, "{plain:?}");
        }
    }

    #[test]
    fn revoking_a_user_closes_their_sockets_and_a_past_time_lifts_the_ban() {
        let c = test_ctx();
        let a = c.registry.register(7);
        let b = c.registry.register(7);
        let other = c.registry.register(8);
        assert_eq!(c.revoke_user(7, u64::MAX).unwrap(), 2);
        assert_eq!(a.shared.close_reason(), Some(CloseReason::Revoked));
        assert_eq!(b.shared.close_reason(), Some(CloseReason::Revoked));
        assert!(other.shared.close_reason().is_none());
        assert!(c.auth.revocations().is_revoked(7, unix_ms()));
        assert_eq!(
            c.revoke_user(7, 1).unwrap(),
            0,
            "a time in the past lifts it"
        );
        assert!(!c.auth.revocations().is_revoked(7, unix_ms()));
        assert!(!c.clear_revocation(7));
    }

    #[test]
    fn unix_ms_is_after_2026() {
        assert!(unix_ms() > 1_767_225_600_000);
    }

    proptest! {
        /// Whatever arrives as the first frame, parsing it never panics.
        #[test]
        fn arbitrary_first_frames_never_panic(bytes in proptest::collection::vec(any::<u8>(), 0..300), text in "\\PC{0,200}") {
            if let Ok(s) = std::str::from_utf8(&bytes) {
                let _ = parse_auth_frame(s);
            }
            let _ = parse_auth_frame(&text);
            let wrapped = format!(r#"{{"t":"auth","d":{{"ticket":{text:?}}}}}"#);
            let _ = parse_auth_frame(&wrapped);
        }
    }
}
