//! One bot player: a user with one socket that seeks games, plays them and reconnects when it
//! must. Everything it chooses (time control, how a game ends, each move, each think time) is a
//! function of the run seed, so a run can be repeated; only the network decides the timing.

use std::collections::VecDeque;
use std::sync::Arc;
use std::sync::atomic::Ordering::Relaxed;
use std::time::{Duration, Instant};

use arena_core::game::{Cmd, Color, Game, format_uci, parse_uci};
use arena_server::conn::unix_ms;
use futures_util::{SinkExt, StreamExt};
use tokio::time::{interval, sleep_until};
use tokio_tungstenite::tungstenite::Message;

use crate::ctx::{Ctx, PlayCfg, Tc};
use crate::frames::{self, Clocks, Frame, Side, is_end_status};
use crate::ledger::{Rx, Violation, bot_name};
use crate::net::{LoginError, Ws, login, open};
use crate::rng::{Rng, mix, mix_text};

/// How a game is planned to end (the same plan is computed by both players from the game id).
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Plan {
    PlayOn,
    Resign {
        side: Side,
        at_ply: u32,
    },
    Draw {
        offerer: Side,
        at_ply: u32,
        accept: bool,
    },
    Abort {
        at_ply: u32,
    },
    FoolsMate,
}

/// How long a player that cancelled its seek stays connected for a `start` that was already on
/// its way (the game is created and committed before the frame is released).
const CANCEL_GRACE: Duration = Duration::from_secs(3);

const FOOLS_MATE: [&str; 4] = ["f2f3", "e7e5", "g2g4", "d8h4"];

impl Plan {
    pub fn for_game(cfg: &PlayCfg, game: &str) -> Plan {
        let mut rng = Rng::new(mix_text(cfg.seed, game, 1));
        let side = if rng.chance(0.5) {
            Side::White
        } else {
            Side::Black
        };
        let at_ply = rng.range(
            u64::from(cfg.plies.0.max(2)),
            u64::from(cfg.plies.1.max(cfg.plies.0.max(2))),
        ) as u32;
        match rng.weighted(&cfg.plan_weights) {
            0 => Plan::Resign { side, at_ply },
            1 => Plan::Draw {
                offerer: side,
                at_ply,
                accept: rng.chance(0.8),
            },
            2 => Plan::Abort {
                at_ply: rng.range(0, 1) as u32,
            },
            3 => Plan::FoolsMate,
            _ => Plan::PlayOn,
        }
    }
}

/// The time control and rating mode of a user: users are paired by index, so both of a pair seek
/// the same pool and the pools hold even numbers.
pub fn user_setup(cfg: &PlayCfg, index: usize) -> (Tc, bool) {
    let mut rng = Rng::new(mix(cfg.seed, (index / 2) as u64, 7));
    let weights: Vec<f64> = cfg.tcs.iter().map(|(_, w)| *w).collect();
    let tc = cfg.tcs[rng.weighted(&weights)].0;
    (tc, rng.chance(cfg.rated_fraction))
}

struct Stall {
    /// Sends nothing while stalled (not even the heartbeat), so the server's idle sweep must
    /// close it; otherwise it keeps the connection busy and only backpressure can.
    silent: bool,
    until: Instant,
    check_at: Instant,
    next_resync: Instant,
}

struct GameState {
    id: String,
    side: Option<Side>,
    mirror: Game,
    have_full: bool,
    plan: Plan,
    clocks: Clocks,
    clocks_at: Instant,
    think_until: Option<Instant>,
    inflight: Option<(Instant, String)>,
    offered: bool,
    accept_at: Option<Instant>,
    will_stall: bool,
    stalled_once: bool,
}

enum End {
    /// The player has nothing left to do.
    Done,
    /// The socket is gone (closed, reset, or dropped on purpose): reconnect after the delay.
    Again(Duration),
    /// Never connect again (the user is banned).
    Fatal,
}

pub struct Player {
    ctx: Arc<Ctx>,
    user: u64,
    tc: Tc,
    rated: bool,
    rng: Rng,
    resume: Option<String>,
    game: Option<GameState>,
    last_epoch: u32,
    storm_seen: u64,
    pending_storm: bool,
    sessions: u32,
    /// A seek is (or may be) waiting in a pool.
    seeking: bool,
    cancel_sent: Option<Instant>,
    /// When the server answered the cancel. A pairing that was already under way still
    /// produces a `start` after it, so the player waits a little before it leaves.
    cancel_done: Option<Instant>,
    /// The server's id for this user, from `hello`; a `rating` frame names it.
    uid: Option<String>,
    /// The games of the last `rating` frames, to catch a duplicate.
    rated_seen: VecDeque<String>,
}

fn after(ms: u64) -> Instant {
    Instant::now() + Duration::from_millis(ms)
}

async fn send(ws: &mut Ws, text: String) -> Result<(), End> {
    ws.send(Message::text(text))
        .await
        .map_err(|_| End::Again(Duration::from_millis(100)))
}

impl Player {
    pub fn new(ctx: Arc<Ctx>, user: u64, index: usize) -> Self {
        let (tc, rated) = user_setup(&ctx.cfg, index);
        let storm_seen = *ctx.storm.borrow();
        Self {
            rng: Rng::new(mix(ctx.cfg.seed, user, 3)),
            ctx,
            user,
            tc,
            rated,
            resume: None,
            game: None,
            last_epoch: 0,
            storm_seen,
            pending_storm: false,
            sessions: 0,
            seeking: false,
            cancel_sent: None,
            cancel_done: None,
            uid: None,
            rated_seen: VecDeque::new(),
        }
    }

    fn rx(&self, epoch: u32) -> Rx {
        Rx {
            user: self.user,
            epoch,
            now_ms: unix_ms(),
        }
    }

    fn seek_gap(&mut self) -> Duration {
        let (lo, hi) = self.ctx.cfg.seek_gap_ms;
        Duration::from_millis(self.rng.range(lo, hi.max(lo)))
    }

    fn finished(&self) -> bool {
        self.game.is_none()
            && self.ctx.stopping()
            && (!self.seeking
                || self
                    .cancel_sent
                    .is_some_and(|t| t.elapsed() > Duration::from_secs(5)))
            && self.cancel_done.is_none_or(|t| t.elapsed() >= CANCEL_GRACE)
    }

    pub async fn run(mut self) {
        let mut failures = 0u32;
        while !self.finished() {
            let epoch = self.ctx.epoch();
            let begun = Instant::now();
            match self.connect().await {
                Ok((ws, hello)) => {
                    failures = 0;
                    self.ctx.stats.connect_ms.record(begun.elapsed());
                    match self.session(ws, hello, epoch).await {
                        End::Done => return,
                        End::Fatal => return,
                        End::Again(delay) => tokio::time::sleep(delay).await,
                    }
                }
                Err(Some(true)) => return,
                Err(_) => {
                    failures += 1;
                    let cap = self.ctx.cfg.backoff_cap_ms;
                    let ceiling = (self.ctx.cfg.backoff_base_ms << failures.min(10)).min(cap);
                    tokio::time::sleep(Duration::from_millis(self.rng.range(0, ceiling))).await;
                }
            }
        }
    }

    /// Opens a socket and signs in. `Err(Some(true))` is fatal (4403); `Err(_)` is retried.
    async fn connect(&mut self) -> Result<(Ws, frames::Hello), Option<bool>> {
        let stats = &self.ctx.stats;
        let mut ws = match open(&self.ctx.target, None).await {
            Ok(ws) => ws,
            Err(_) => {
                stats.connect_failures.fetch_add(1, Relaxed);
                return Err(None);
            }
        };
        let using_resume = self.ctx.cfg.use_resume && self.resume.is_some();
        let auth = match (&self.resume, using_resume) {
            (Some(token), true) => frames::auth_resume(token),
            _ => self.ctx.target.auth_ticket(self.user),
        };
        match login(&mut ws, auth).await {
            Ok(hello) => {
                stats.connects.fetch_add(1, Relaxed);
                Ok((ws, hello))
            }
            Err(error) => {
                stats.login_rejects.fetch_add(1, Relaxed);
                let code = match &error {
                    LoginError::Closed(code) => *code,
                    _ => None,
                };
                stats.close(&format!(
                    "login-{}",
                    code.map_or("none".to_owned(), |c| c.to_string())
                ));
                if code == Some(4401) {
                    self.resume = None;
                }
                Err(Some(code == Some(4403)))
            }
        }
    }

    fn begin_game(&mut self, id: &str, side: Option<Side>) {
        let cfg = &self.ctx.cfg;
        let will_stall = Rng::new(mix_text(cfg.seed, id, self.user)).chance(cfg.slow_fraction);
        self.game = Some(GameState {
            id: id.to_owned(),
            side,
            mirror: Game::new(),
            have_full: false,
            plan: Plan::for_game(cfg, id),
            clocks: Clocks::default(),
            clocks_at: Instant::now(),
            think_until: None,
            inflight: None,
            offered: false,
            accept_at: None,
            will_stall,
            stalled_once: false,
        });
        self.ctx.stats.games_started.fetch_add(1, Relaxed);
    }

    async fn session(&mut self, mut ws: Ws, hello: frames::Hello, epoch: u32) -> End {
        let ctx = Arc::clone(&self.ctx);
        ctx.stats.opened();
        ctx.ledger().connection_lost(self.user);
        if let Some(token) = hello.resume {
            self.resume = Some(token);
        }
        if hello.u.is_some() {
            self.uid = hello.u;
        }
        if epoch > self.last_epoch {
            self.last_epoch = epoch;
            ctx.stats.kill_reconnected.fetch_add(1, Relaxed);
            if let Some(at) = *ctx
                .kill_at
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
            {
                ctx.stats.kill_ms.record(at.elapsed());
            }
        }
        if self.pending_storm {
            self.pending_storm = false;
            ctx.stats.storm_reconnected.fetch_add(1, Relaxed);
            if let Some(at) = *ctx
                .storm_at
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
            {
                ctx.stats.storm_ms.record(at.elapsed());
            }
        }
        ctx.stats
            .reconnects
            .fetch_add(u64::from(self.sessions > 0), Relaxed);
        self.sessions += 1;
        let end = self.drive(&mut ws, hello.g, hello.hb, epoch).await;
        ctx.stats.closed();
        ctx.ledger().connection_lost(self.user);
        if let Some(game) = &mut self.game {
            game.have_full = false;
            game.inflight = None;
            game.think_until = None;
            game.accept_at = None;
        }
        end
    }

    async fn drive(
        &mut self,
        ws: &mut Ws,
        hello_game: Option<String>,
        hb_ms: u64,
        epoch: u32,
    ) -> End {
        let ctx = Arc::clone(&self.ctx);
        let mut heartbeat = interval(Duration::from_millis(hb_ms.clamp(1_000, 30_000)));
        heartbeat.tick().await;
        let mut storm_rx = ctx.storm.subscribe();
        let mut stall: Option<Stall> = None;
        let mut seek_at: Option<Instant> = None;
        let known = self.game.as_ref().map(|g| g.id.clone());
        if let Some(id) = hello_game.or(known) {
            if self.game.as_ref().is_none_or(|g| g.id != id) {
                self.begin_game(&id, None);
            }
            if ws.send(Message::text(frames::sub(&id))).await.is_err() {
                return End::Again(Duration::ZERO);
            }
        } else {
            seek_at = Some(Instant::now() + self.seek_gap());
        }
        loop {
            if self.finished() {
                let _ = ws.close(None).await;
                return End::Done;
            }
            if self.game.is_none()
                && self.seeking
                && self.cancel_sent.is_none()
                && self.ctx.stopping()
            {
                self.cancel_sent = Some(Instant::now());
                if send(ws, frames::seek_cancel()).await.is_err() {
                    return End::Again(Duration::from_millis(100));
                }
            }
            let reading = stall.as_ref().is_none_or(|s| Instant::now() >= s.until);
            let wake = self.next_wake(seek_at, stall.as_ref());
            tokio::select! {
                message = ws.next(), if reading => {
                    match message {
                        Some(Ok(Message::Text(text))) => {
                            if let Err(end) = self.on_text(ws, &text, epoch, &mut seek_at, &mut stall).await {
                                return end;
                            }
                        }
                        Some(Ok(Message::Close(frame))) => {
                            let code = frame.map(|f| u16::from(f.code));
                            ctx.ledger().connection_closed(unix_ms());
                            self.note_close(code, &mut stall);
                            return if code == Some(4403) { End::Fatal } else { End::Again(self.close_delay(code)) };
                        }
                        Some(Ok(_)) => {}
                        Some(Err(_)) | None => {
                            ctx.ledger().connection_closed(unix_ms());
                            self.note_close(None, &mut stall);
                            return End::Again(Duration::from_millis(100));
                        }
                    }
                }
                () = sleep_until(wake.into()) => {
                    if let Err(end) = self.on_timer(ws, epoch, &mut seek_at, &mut stall).await {
                        return end;
                    }
                }
                _ = heartbeat.tick() => {
                    if stall.as_ref().is_some_and(|s| s.silent && Instant::now() < s.until) {
                        continue;
                    }
                    if ws.send(Message::text(frames::heartbeat())).await.is_err() {
                        return End::Again(Duration::from_millis(100));
                    }
                }
                changed = storm_rx.changed() => {
                    if changed.is_ok() {
                        let generation = *storm_rx.borrow_and_update();
                        if generation != self.storm_seen {
                            self.storm_seen = generation;
                            self.pending_storm = true;
                            let window = ctx.storm_window_ms.load(Relaxed);
                            return End::Again(Duration::from_millis(self.rng.range(0, window)));
                        }
                    }
                }
            }
        }
    }

    fn close_delay(&mut self, code: Option<u16>) -> Duration {
        match code {
            Some(4503 | 4429) => Duration::from_millis(self.rng.range(500, 2_000)),
            _ => Duration::from_millis(self.rng.range(50, 300)),
        }
    }

    fn note_close(&mut self, code: Option<u16>, stall: &mut Option<Stall>) {
        let stats = &self.ctx.stats;
        stats.close(&code.map_or("eof".to_owned(), |c| c.to_string()));
        if let Some(s) = stall.take() {
            let (total, silent) = if code == Some(4408) {
                (&stats.slow_closed_4408, &stats.silent_closed_4408)
            } else {
                (&stats.slow_closed_other, &stats.silent_closed_other)
            };
            total.fetch_add(1, Relaxed);
            if s.silent {
                silent.fetch_add(1, Relaxed);
            }
        } else if code == Some(4408) {
            stats.unexpected_4408.fetch_add(1, Relaxed);
        }
    }

    fn next_wake(&self, seek_at: Option<Instant>, stall: Option<&Stall>) -> Instant {
        let mut wake = Instant::now() + Duration::from_millis(500);
        let mut consider = |t: Option<Instant>| {
            if let Some(t) = t {
                wake = wake.min(t);
            }
        };
        consider(seek_at);
        if let Some(game) = &self.game {
            consider(game.think_until);
            consider(game.accept_at);
        }
        if let Some(s) = stall {
            consider(Some(if Instant::now() < s.until {
                s.next_resync
            } else {
                s.check_at
            }));
        }
        wake
    }

    async fn on_timer(
        &mut self,
        ws: &mut Ws,
        epoch: u32,
        seek_at: &mut Option<Instant>,
        stall: &mut Option<Stall>,
    ) -> Result<(), End> {
        let now = Instant::now();
        if let Some(s) = stall.as_mut() {
            if now < s.until {
                if !s.silent && now >= s.next_resync {
                    s.next_resync = now + Duration::from_millis(100);
                    if let Some(game) = &self.game {
                        send(ws, frames::resync(&game.id, 0)).await?;
                    }
                }
            } else if now >= s.check_at {
                self.ctx.stats.slow_not_closed.fetch_add(1, Relaxed);
                if s.silent {
                    self.ctx.stats.silent_not_closed.fetch_add(1, Relaxed);
                }
                *stall = None;
            }
        }
        if stall.as_ref().is_none_or(|s| now >= s.until) {
            self.schedule_think(false);
        }
        if seek_at.is_some_and(|t| now >= t) {
            if self.ctx.stopping() {
                *seek_at = None;
            } else {
                self.seeking = true;
                send(ws, frames::seek(self.tc.init_s, self.tc.inc_s, self.rated)).await?;
                *seek_at = Some(after(130_000));
            }
        }
        let think_due = self
            .game
            .as_ref()
            .is_some_and(|g| g.think_until.is_some_and(|t| now >= t));
        if think_due {
            self.act(ws, epoch).await?;
        }
        let accept_due = self
            .game
            .as_ref()
            .is_some_and(|g| g.accept_at.is_some_and(|t| now >= t));
        if accept_due && let Some(game) = self.game.as_mut() {
            game.accept_at = None;
            let id = game.id.clone();
            if let Some(side) = game.side {
                self.ctx
                    .ledger()
                    .sent_action(self.rx(epoch), &id, side, "draw-accept");
            }
            send(ws, frames::action("draw-accept", &id)).await?;
        }
        Ok(())
    }

    /// The move, resign, abort or offer that is due now.
    async fn act(&mut self, ws: &mut Ws, epoch: u32) -> Result<(), End> {
        let hard = self.ctx.hard_stopping();
        let rx = self.rx(epoch);
        let max_plies = self.ctx.cfg.max_plies;
        let Some(game) = self.game.as_mut() else {
            return Ok(());
        };
        game.think_until = None;
        let (Some(me), false) = (game.side, game.mirror.is_over()) else {
            return Ok(());
        };
        let ply = game.mirror.ply();
        let id = game.id.clone();
        let quit = hard || ply >= max_plies;
        let kind = match game.plan {
            _ if quit => Some(if ply >= 2 { "resign" } else { "abort" }),
            Plan::Abort { at_ply } if ply >= at_ply && ply < 2 => Some("abort"),
            Plan::Resign { side, at_ply } if side == me && ply >= at_ply && ply >= 2 => {
                Some("resign")
            }
            _ => None,
        };
        if let Some(kind) = kind {
            self.ctx.ledger().sent_action(rx, &id, me, kind);
            return send(ws, frames::action(kind, &id)).await;
        }
        if let Plan::Draw {
            offerer, at_ply, ..
        } = game.plan
            && offerer == me
            && ply >= at_ply
            && ply >= 2
            && !game.offered
        {
            game.offered = true;
            self.ctx.ledger().sent_action(rx, &id, me, "draw-offer");
            send(ws, frames::action("draw-offer", &id)).await?;
        }
        let Some(game) = self.game.as_mut() else {
            return Ok(());
        };
        let uci = match (game.plan, FOOLS_MATE.get(ply as usize)) {
            (Plan::FoolsMate, Some(uci)) => (*uci).to_owned(),
            _ => {
                let legal = game.mirror.legal_moves();
                if legal.is_empty() {
                    return Ok(());
                }
                let pick = mix_text(self.ctx.cfg.seed, &id, u64::from(ply)) as usize % legal.len();
                match format_uci(legal[pick]) {
                    Ok(uci) => uci,
                    Err(_) => return Ok(()),
                }
            }
        };
        game.inflight = Some((Instant::now(), uci.clone()));
        self.ctx.stats.moves_sent.fetch_add(1, Relaxed);
        self.ctx.ledger().sent_move(rx, &id, me, ply, &uci);
        send(ws, frames::play(&id, &uci)).await?;
        if self.rng.chance(self.ctx.cfg.reconnect_prob) {
            return Err(End::Again(Duration::from_millis(
                self.rng.range(100, 1_500),
            )));
        }
        Ok(())
    }

    fn schedule_think(&mut self, stalled: bool) {
        let cfg = &self.ctx.cfg;
        let Some(game) = self.game.as_mut() else {
            return;
        };
        let (Some(me), true) = (game.side, game.have_full) else {
            return;
        };
        if game.mirror.is_over()
            || game.inflight.is_some()
            || game.think_until.is_some()
            || Side::from(game.mirror.turn()) != me
            || stalled
        {
            return;
        }
        let ply = game.mirror.ply();
        let mut rng = Rng::new(mix_text(
            cfg.seed,
            &game.id,
            u64::from(ply) | (me.index() as u64) << 40,
        ));
        let mut ms = rng.lognormal(cfg.think_median_ms, cfg.think_sigma);
        if ply < 2 {
            ms = ms.min(1_000.0);
        }
        let remaining_ms = (game.clocks.get(me).max(0) * 10) as f64;
        ms = ms.min(remaining_ms * 0.4).max(1.0);
        game.think_until = Some(Instant::now() + Duration::from_micros((ms * 1_000.0) as u64));
    }

    async fn on_text(
        &mut self,
        ws: &mut Ws,
        text: &str,
        epoch: u32,
        seek_at: &mut Option<Instant>,
        stall: &mut Option<Stall>,
    ) -> Result<(), End> {
        let ctx = Arc::clone(&self.ctx);
        ctx.stats.frames_in.fetch_add(1, Relaxed);
        let Ok(frame) = serde_json::from_str::<Frame>(text) else {
            ctx.stats.parse_errors.fetch_add(1, Relaxed);
            return Ok(());
        };
        let rx = self.rx(epoch);
        if matches!(
            frame,
            Frame::Full(_) | Frame::Move(_) | Frame::End(_) | Frame::Offer(_) | Frame::Clock(_)
        ) {
            ctx.ledger().frame(rx, &frame);
        }
        match frame {
            Frame::Start(start) => {
                self.seeking = false;
                ctx.ledger().start(rx, &start.g, start.col);
                self.begin_game(&start.g, Some(start.col));
                *seek_at = None;
                send(ws, frames::sub(&start.g)).await?;
            }
            Frame::Full(full) => {
                if self.game.as_ref().is_none_or(|g| g.id != full.g) {
                    if self.game.is_some() {
                        return Ok(());
                    }
                    self.begin_game(&full.g, None);
                    *seek_at = None;
                }
                let name = bot_name(self.user);
                let mut mirror = Game::new();
                let mut broken = None;
                for (index, uci) in full.moves.split_whitespace().enumerate() {
                    let step = parse_uci(mirror.position(), uci)
                        .map_err(|e| e.to_string())
                        .and_then(|packed| {
                            let by = mirror.turn();
                            mirror
                                .apply(Cmd::Move { by, packed })
                                .map(|_| ())
                                .map_err(|e| e.to_string())
                        });
                    if let Err(error) = step {
                        broken = Some(format!("move {index} {uci}: {error}"));
                        break;
                    }
                }
                if let Some(detail) = broken {
                    ctx.stats.mirror_errors.fetch_add(1, Relaxed);
                    ctx.ledger().report(
                        Violation::new('b', "illegal-game-received", Some(&full.g), detail)
                            .user(self.user),
                    );
                }
                let Some(game) = self.game.as_mut() else {
                    return Ok(());
                };
                game.side = game.side.or(if full.w.u == name {
                    Some(Side::White)
                } else if full.b.u == name {
                    Some(Side::Black)
                } else {
                    None
                });
                game.mirror = mirror;
                game.have_full = true;
                game.clocks = Clocks {
                    w: full.c.w,
                    b: full.c.b,
                };
                game.clocks_at = Instant::now();
                game.inflight = None;
                game.think_until = None;
                if is_end_status(&full.st) {
                    return self.finish_game(ws, seek_at, stall).await;
                }
                self.schedule_think(stall.as_ref().is_some_and(|s| Instant::now() < s.until));
                self.maybe_stall(stall);
            }
            Frame::Move(m) => {
                let Some(game) = self.game.as_mut().filter(|g| g.id == m.g) else {
                    return Ok(());
                };
                if game.inflight.as_ref().is_some_and(|(_, uci)| *uci == m.u) {
                    if let Some((sent, _)) = game.inflight.take()
                        && stall.is_none()
                    {
                        ctx.stats.rtt.record(sent.elapsed());
                    }
                    ctx.stats.moves_acked.fetch_add(1, Relaxed);
                }
                let step = parse_uci(game.mirror.position(), &m.u)
                    .map_err(|e| e.to_string())
                    .and_then(|packed| {
                        let by = game.mirror.turn();
                        game.mirror
                            .apply(Cmd::Move { by, packed })
                            .map(|_| ())
                            .map_err(|e| e.to_string())
                    });
                game.clocks = m.c;
                game.clocks_at = Instant::now();
                if let Err(error) = step {
                    ctx.stats.mirror_errors.fetch_add(1, Relaxed);
                    ctx.ledger().report(
                        Violation::new(
                            'b',
                            "illegal-move-received",
                            Some(&m.g),
                            format!("{}: {error}", m.u),
                        )
                        .user(self.user),
                    );
                    let id = game.id.clone();
                    return send(ws, frames::resync(&id, m.v)).await;
                }
                self.schedule_think(stall.as_ref().is_some_and(|s| Instant::now() < s.until));
                self.maybe_stall(stall);
            }
            Frame::End(e) => {
                if self.game.as_ref().is_some_and(|g| g.id == e.g) {
                    return self.finish_game(ws, seek_at, stall).await;
                }
            }
            Frame::Offer(o) => {
                let Some(game) = self.game.as_mut().filter(|g| g.id == o.g) else {
                    return Ok(());
                };
                if o.on && Some(o.by) != game.side {
                    if let Plan::Draw { accept: true, .. } = game.plan {
                        game.accept_at = Some(after(self.rng.range(20, 400)));
                    }
                } else if !o.on {
                    game.accept_at = None;
                }
            }
            Frame::Err(e) => {
                ctx.stats.server_err(&e.c);
                return self.on_err(ws, &e.c, e.g.as_deref(), seek_at).await;
            }
            Frame::SeekEnd => {
                self.seeking = false;
                if self.cancel_sent.take().is_some() {
                    self.cancel_done = Some(Instant::now());
                }
                if self.game.is_none() && !ctx.stopping() {
                    *seek_at = Some(Instant::now() + self.seek_gap());
                }
            }
            Frame::Rating(r) => {
                ctx.stats.rating_frames.fetch_add(1, Relaxed);
                let mine = |side: &Option<frames::RatingSide>| {
                    side.as_ref()
                        .is_some_and(|s| self.uid.as_ref() == Some(&s.u))
                };
                let problem = if self.rated_seen.contains(&r.g) {
                    Some(format!("second rating frame ({})", r.st))
                } else {
                    match r.st.as_str() {
                        "applied" if !mine(&r.w) && !mine(&r.b) => {
                            Some("applied rating names neither side as this player".to_owned())
                        }
                        "applied" | "failed" => None,
                        other => Some(format!("unknown rating state {other}")),
                    }
                };
                if let Some(detail) = problem {
                    ctx.ledger().report(
                        Violation::new('b', "rating-frame", Some(&r.g), detail).user(self.user),
                    );
                }
                if self.rated_seen.len() == 16 {
                    self.rated_seen.pop_front();
                }
                self.rated_seen.push_back(r.g);
            }
            Frame::Reconnect(r) => {
                return Err(End::Again(Duration::from_millis(r.after_ms)));
            }
            Frame::N(h) => {
                if let Some(token) = h.resume {
                    self.resume = Some(token);
                }
            }
            _ => {}
        }
        Ok(())
    }

    async fn on_err(
        &mut self,
        ws: &mut Ws,
        code: &str,
        game_id: Option<&str>,
        seek_at: &mut Option<Instant>,
    ) -> Result<(), End> {
        // A `gone` that names no game while the `sub` of the current one is unanswered is the
        // answer to that `sub` (a server that predates `g` on it): the game is gone.
        let sub_unanswered = (code == "gone" && game_id.is_none())
            .then(|| {
                self.game
                    .as_ref()
                    .filter(|g| !g.have_full)
                    .map(|g| g.id.clone())
            })
            .flatten();
        if let Some(id) = game_id.map(str::to_owned).or(sub_unanswered) {
            let Some(game) = self.game.as_mut().filter(|g| g.id == id) else {
                return Ok(());
            };
            game.inflight = None;
            match code {
                "gone" => {
                    self.ctx.stats.games_gone.fetch_add(1, Relaxed);
                    self.ctx.ledger().view_gone(self.user, &id);
                    self.game = None;
                    *seek_at = Some(Instant::now() + self.seek_gap());
                }
                "stale" | "paused" | "turn" | "illegal" | "badmove" | "away" | "displaced" => {
                    game.think_until = Some(after(300));
                }
                "capacity" | "busy" => game.think_until = Some(after(500)),
                _ => {}
            }
            return Ok(());
        }
        match code {
            "busy" => *seek_at = Some(after(self.rng.range(500, 1_500))),
            "rate-limited" => *seek_at = Some(after(2_000)),
            "already-playing" => {
                return Err(End::Again(Duration::from_millis(200)));
            }
            _ => {}
        }
        let _ = ws;
        Ok(())
    }

    fn maybe_stall(&mut self, stall: &mut Option<Stall>) {
        let Some(game) = self.game.as_mut() else {
            return;
        };
        if stall.is_none() && game.will_stall && !game.stalled_once && game.mirror.ply() >= 4 {
            game.stalled_once = true;
            let now = Instant::now();
            let until = now + Duration::from_millis(self.ctx.cfg.stall_ms);
            let silent =
                Rng::new(mix_text(self.ctx.cfg.seed, &game.id, self.user ^ 0xa5a5)).chance(0.5);
            if silent {
                self.ctx.stats.silent_stalled.fetch_add(1, Relaxed);
            }
            *stall = Some(Stall {
                silent,
                until,
                check_at: until + Duration::from_secs(10),
                next_resync: now,
            });
            self.ctx.stats.slow_stalled.fetch_add(1, Relaxed);
        }
    }

    async fn finish_game(
        &mut self,
        ws: &mut Ws,
        seek_at: &mut Option<Instant>,
        _stall: &mut Option<Stall>,
    ) -> Result<(), End> {
        let Some(game) = self.game.take() else {
            return Ok(());
        };
        self.ctx.stats.games_ended.fetch_add(1, Relaxed);
        *seek_at = Some(Instant::now() + self.seek_gap());
        send(ws, frames::unsub(&game.id)).await
    }
}

impl From<Color> for Side {
    fn from(color: Color) -> Self {
        match color {
            Color::White => Side::White,
            Color::Black => Side::Black,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn plans_are_deterministic_and_follow_the_weights() {
        let cfg = PlayCfg::default();
        assert_eq!(
            Plan::for_game(&cfg, "0000000a"),
            Plan::for_game(&cfg, "0000000a")
        );
        let mut counts = [0usize; 5];
        for i in 0..4_000 {
            let plan = Plan::for_game(&cfg, &format!("g{i}"));
            counts[match plan {
                Plan::Resign { .. } => 0,
                Plan::Draw { .. } => 1,
                Plan::Abort { .. } => 2,
                Plan::FoolsMate => 3,
                Plan::PlayOn => 4,
            }] += 1;
        }
        assert!(counts[0] > 1_200 && counts[0] < 1_600, "{counts:?}");
        assert!(counts[4] > 1_600 && counts[4] < 2_000, "{counts:?}");
    }

    #[test]
    fn partners_share_a_time_control() {
        let cfg = PlayCfg::default();
        for pair in 0..50 {
            assert_eq!(user_setup(&cfg, pair * 2), user_setup(&cfg, pair * 2 + 1));
        }
    }
}
