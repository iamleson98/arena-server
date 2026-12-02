//! One task per WebSocket (`docs/ARCHITECTURE.md` §3, `docs/PROTOCOL.md` "Socket lifecycle").
//!
//! Lifecycle: upgrade done -> **first frame is auth** (within the first-frame timeout) -> `hello`
//! -> loop { inbound frame | queued server frame | close request } -> close frame -> `ConnGone`
//! to every shard the socket spoke to, after its last message.
//!
//! The seat of a player is derived only from the verified ticket (or resume token): a client
//! field naming a user is never read. Frames from the shards arrive through the socket's bounded
//! queue, written to the wire here; the shard never waits for this task.

use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use arena_core::ids::GameId;
use axum::extract::ws::{CloseFrame, Message, Utf8Bytes, WebSocket};
use bytes::{Bytes, BytesMut};
use serde::Deserialize;
use tokio::sync::mpsc;
use tokio::time::{timeout, timeout_at};

use crate::admission::{Admission, Admitted, Refusal};
use crate::auth::{Auth, Reject, Session};
use crate::bucket::TokenBucket;
use crate::close::CloseReason;
use crate::config::Limits;
use crate::metrics::{self, Metrics};
use crate::registry::{ConnShared, Registration, Registry};
use crate::shard::{ConnRef, GameHandle, Input, MoveIn, MoveSpec, mono_now_cs, shard_of};
use crate::wire::{self, ClientFrame, ErrCode, HelloView, parse_client};

/// How long a closing socket waits for the peer's close reply before it is dropped.
const CLOSE_WAIT: Duration = Duration::from_secs(1);
/// An unanswered RTT probe is replaced after this long.
const PROBE_TIMEOUT: Duration = Duration::from_secs(5);

/// Wall clock in Unix milliseconds. Used for tickets and `ts` fields, never for game clocks.
pub fn unix_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX))
}

/// Everything a socket task needs; shared by all of them.
pub struct ConnCtx {
    pub limits: Limits,
    pub auth: Arc<Auth>,
    pub registry: Arc<Registry>,
    /// Input queue of every game shard, indexed by shard.
    pub shards: Arc<[mpsc::Sender<Input>]>,
    pub metrics: Arc<Metrics>,
    pub admission: Arc<Admission>,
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

    /// The upgrade is complete: the handshake budget is free again.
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

/// The set of shards a socket has sent to, so `ConnGone` reaches exactly those.
#[derive(Default)]
struct ShardSet {
    words: Vec<u64>,
}

impl ShardSet {
    fn insert(&mut self, shard: usize) {
        let word = shard / 64;
        if self.words.len() <= word {
            self.words.resize(word + 1, 0);
        }
        self.words[word] |= 1 << (shard % 64);
    }

    fn iter(&self) -> impl Iterator<Item = usize> + '_ {
        self.words.iter().enumerate().flat_map(|(w, &bits)| {
            (0..64)
                .filter(move |b| bits & (1 << b) != 0)
                .map(move |b| w * 64 + b)
        })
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
    /// Send `input` to `shard`; forget the cached handle of `forget` first.
    Shard {
        shard: usize,
        input: Input,
        forget: Option<u64>,
    },
}

/// The facts about a socket that frame routing needs. `user` is the verified identity.
struct RouteCtx {
    conn: ConnRef,
    user: u64,
    rtt_cs: Option<u32>,
    recv_cs: u64,
    shard_count: u32,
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
        ClientFrame::SubGame { game } => Routed::Shard {
            shard: shard_of(game.get(), ctx.shard_count) as usize,
            input: Input::Subscribe {
                conn,
                game_id: game.get(),
                user: Some(ctx.user),
            },
            forget: None,
        },
        ClientFrame::UnsubGame { game } => match handle(game.get()) {
            Some(h) => Routed::Shard {
                shard: usize::from(h.shard),
                input: Input::Unsubscribe { conn, game: h },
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
    }
}

/// Runs a socket from the completed upgrade to its end.
pub async fn run(ctx: Arc<ConnCtx>, mut ws: WebSocket, mut guard: Guard) {
    guard.finish_handshake();
    metrics::inc(&ctx.metrics.upgrades_total);
    let reason = match authenticate(&ctx, &mut ws).await {
        Ok(session) => serve(&ctx, &mut ws, session).await,
        Err(reason) => reason,
    };
    ctx.metrics.closed(reason);
    finish(ws, reason, ctx.limits.retry_after_s).await;
}

fn reject(ctx: &ConnCtx, why: Reject) -> CloseReason {
    ctx.metrics.rejected(why);
    CloseReason::AuthFailed
}

/// Waits for the auth frame and verifies it. Every failure is `AuthFailed` (4401) for the
/// client; the metrics label says which check failed.
async fn authenticate(ctx: &ConnCtx, ws: &mut WebSocket) -> Result<Session, CloseReason> {
    if !ctx.admission.is_ready() {
        ctx.metrics.refused(if ctx.admission.is_draining() {
            Refusal::Draining
        } else {
            Refusal::Shed
        });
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
    verified.map_err(|why| reject(ctx, why))
}

/// The authenticated phase. Always ends with the socket removed from the registry and
/// `ConnGone` sent to the shards it used.
async fn serve(ctx: &Arc<ConnCtx>, ws: &mut WebSocket, session: Session) -> CloseReason {
    let Registration {
        conn,
        mut rx,
        shared,
        evicted: _,
    } = ctx.registry.register(session.identity.user);
    metrics::inc(&ctx.metrics.sockets);
    // A socket that finished authenticating while the server started to drain would miss both
    // the `reconnect` broadcast and the close-all.
    if ctx.admission.is_draining() {
        shared.request_close(CloseReason::Overloaded);
    }
    let mut live = Live {
        ctx,
        conn,
        shared,
        session,
        bucket: TokenBucket::new(ctx.limits.msg_per_s, ctx.limits.msg_burst, 0),
        started: Instant::now(),
        touched: ShardSet::default(),
        rtt_cs: None,
        probe: None,
        probe_seq: 0,
        resume_issued_ms: 0,
        buf: BytesMut::with_capacity(512),
    };
    let reason = live.run(ws, &mut rx).await;
    // No new frames for a socket that is going away, then the shards learn it left.
    ctx.registry.remove(conn);
    metrics::dec(&ctx.metrics.sockets);
    for shard in live.touched.iter() {
        if let Some(tx) = ctx.shards.get(shard) {
            let _ = tx.send(Input::ConnGone { conn }).await;
        }
    }
    reason
}

struct Live<'a> {
    ctx: &'a Arc<ConnCtx>,
    conn: ConnRef,
    shared: Arc<ConnShared>,
    session: Session,
    bucket: TokenBucket,
    started: Instant,
    touched: ShardSet,
    /// Smoothed server-measured round trip in centiseconds (WebSocket ping/pong).
    rtt_cs: Option<u32>,
    probe: Option<(u64, Instant)>,
    probe_seq: u64,
    resume_issued_ms: u64,
    buf: BytesMut,
}

impl Live<'_> {
    async fn run(&mut self, ws: &mut WebSocket, rx: &mut mpsc::Receiver<Bytes>) -> CloseReason {
        if let Err(reason) = self.send_hello(ws).await {
            return reason;
        }
        if let Err(reason) = self.send_probe(ws).await {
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
        let resume = self.ctx.auth.issue_resume(&self.session, now);
        self.resume_issued_ms = now;
        let identity = &self.session.identity;
        wire::write_hello(
            &mut self.buf,
            &HelloView {
                user: identity.user,
                name: &identity.name,
                resume: resume.as_ref().map(|r| (r.token.as_str(), r.expires_ms)),
                ts_ms: now,
                heartbeat_ms: self.ctx.limits.heartbeat_ms,
                idle_ms: self.ctx.limits.idle_timeout_ms,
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
        let ctx = RouteCtx {
            conn: self.conn,
            user: self.session.identity.user,
            rtt_cs: self.rtt_cs,
            recv_cs,
            shard_count: self.shard_count(),
        };
        match route(frame, &ctx, |game_id| self.shared.handle(game_id)) {
            Routed::Nothing => Ok(()),
            Routed::Heartbeat => self.on_ping(ws).await,
            Routed::Gone(gid) => self.err_gone(ws, &gid).await,
            Routed::Shard {
                shard,
                input,
                forget,
            } => {
                if let Some(game_id) = forget {
                    self.shared.forget(game_id);
                }
                self.input(shard, input).await
            }
        }
    }

    fn shard_count(&self) -> u32 {
        u32::try_from(self.ctx.shards.len()).unwrap_or(u32::MAX)
    }

    /// Queues `input` on a shard, waiting if its queue is full (the socket stops reading, so
    /// TCP pushes back on the sender).
    async fn input(&mut self, shard: usize, input: Input) -> Result<(), CloseReason> {
        let Some(tx) = self.ctx.shards.get(shard) else {
            return Err(CloseReason::ShardGone);
        };
        self.touched.insert(shard);
        tx.send(input).await.map_err(|_| CloseReason::ShardGone)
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
        let fresh = (now.saturating_sub(self.resume_issued_ms)
            >= self.ctx.auth.resume_refresh_ms())
        .then(|| self.ctx.auth.issue_resume(&self.session, now))
        .flatten();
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
        if probe_free && (self.rtt_cs.is_none() || self.shared.in_game()) {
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

    fn ctx() -> RouteCtx {
        RouteCtx {
            conn: ConnRef {
                idx: 5,
                generation: 2,
            },
            user: 77,
            rtt_cs: Some(9),
            recv_cs: 1234,
            shard_count: 8,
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
        assert_eq!(user, Some(c.user));
    }

    #[test]
    fn shard_set_tracks_any_shard_index() {
        let mut set = ShardSet::default();
        assert_eq!(set.iter().count(), 0);
        for s in [0, 5, 63, 64, 200, 5] {
            set.insert(s);
        }
        assert_eq!(set.iter().collect::<Vec<_>>(), vec![0, 5, 63, 64, 200]);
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
