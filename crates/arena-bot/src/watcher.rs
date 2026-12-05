//! Sockets that do not play: idle ones (heartbeat only), spectators, slow readers that stop
//! reading while the server keeps sending, and guests (`/watch`, no account) that check what
//! they are sent.

use std::collections::{BTreeMap, HashSet};
use std::sync::atomic::Ordering::Relaxed;
use std::sync::atomic::{AtomicI64, AtomicU64};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::{Duration, Instant};

use arena_server::conn::unix_ms;
use futures_util::{SinkExt, StreamExt};
use tokio::time::interval;
use tokio_tungstenite::tungstenite::Message;

use crate::ctx::{Ctx, bump};
use crate::frames::{self, Frame, is_end_status};
use crate::hist::Hist;
use crate::net::{OpenError, Ws, login, open, open_at};
use crate::rng::{Rng, mix};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Mode {
    /// Authenticated and silent apart from the heartbeat.
    Idle,
    /// Watches live games and reads everything.
    Watch,
    /// Subscribes to live games, then stops reading and keeps the server writing.
    Slow,
}

fn pause(ms: u64) -> impl Future<Output = ()> {
    tokio::time::sleep(Duration::from_millis(ms))
}

/// Runs one non-playing socket until the run is stopped (a slow reader: until it has seen its
/// socket closed).
pub async fn run(ctx: Arc<Ctx>, user: u64, mode: Mode) {
    let mut rng = Rng::new(mix(ctx.cfg.seed, user, 5));
    let mut resume: Option<String> = None;
    let mut storm_seen = *ctx.storm.borrow();
    let mut pending_storm = false;
    let mut failures = 0u32;
    while !ctx.hard_stopping() {
        let begun = Instant::now();
        let Ok(mut ws) = open(&ctx.target, (mode == Mode::Slow).then_some(4096)).await else {
            ctx.stats.connect_failures.fetch_add(1, Relaxed);
            failures += 1;
            pause(rng.range(
                0,
                (ctx.cfg.backoff_base_ms << failures.min(8)).min(ctx.cfg.backoff_cap_ms),
            ))
            .await;
            continue;
        };
        let auth = match (&resume, ctx.cfg.use_resume) {
            (Some(token), true) => frames::auth_resume(token),
            _ => ctx.target.auth_ticket(user),
        };
        let hello = match login(&mut ws, auth).await {
            Ok(hello) => hello,
            Err(_) => {
                ctx.stats.login_rejects.fetch_add(1, Relaxed);
                resume = None;
                failures += 1;
                pause(rng.range(
                    0,
                    (ctx.cfg.backoff_base_ms << failures.min(8)).min(ctx.cfg.backoff_cap_ms),
                ))
                .await;
                continue;
            }
        };
        failures = 0;
        ctx.stats.connects.fetch_add(1, Relaxed);
        ctx.stats.connect_ms.record(begun.elapsed());
        resume = hello.resume.or(resume);
        if pending_storm {
            pending_storm = false;
            ctx.stats.storm_reconnected.fetch_add(1, Relaxed);
            if let Some(at) = *ctx
                .storm_at
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
            {
                ctx.stats.storm_ms.record(at.elapsed());
            }
        }
        ctx.stats.opened();
        let outcome = hold(
            &ctx,
            &mut ws,
            mode,
            mode == Mode::Slow && user % 2 == 1,
            hello.hb,
            &mut storm_seen,
            &mut rng,
        )
        .await;
        ctx.stats.closed();
        match outcome {
            Held::Stop | Held::SlowDone => return,
            Held::Storm(delay) => {
                pending_storm = true;
                pause(delay).await;
            }
            Held::Lost => pause(rng.range(50, 500)).await,
        }
    }
}

enum Held {
    Stop,
    SlowDone,
    Storm(u64),
    Lost,
}

async fn hold(
    ctx: &Arc<Ctx>,
    ws: &mut Ws,
    mode: Mode,
    silent: bool,
    hb_ms: u64,
    storm_seen: &mut u64,
    rng: &mut Rng,
) -> Held {
    let mut heartbeat = interval(Duration::from_millis(hb_ms.clamp(1_000, 30_000)));
    heartbeat.tick().await;
    let mut tick = interval(Duration::from_millis(500));
    let mut storm_rx = ctx.storm.subscribe();
    let mut subscribed: Vec<String> = Vec::new();
    let mut stall_until: Option<Instant> = None;
    let mut check_at: Option<Instant> = None;
    let began = Instant::now();
    loop {
        let reading = stall_until.is_none_or(|t| Instant::now() >= t);
        tokio::select! {
            message = ws.next(), if reading => match message {
                Some(Ok(Message::Close(frame))) => {
                    let code = frame.map(|f| u16::from(f.code));
                    ctx.stats.close(&code.map_or("eof".to_owned(), |c| c.to_string()));
                    return finish_close(ctx, mode, silent, code, stall_until.is_some());
                }
                Some(Ok(Message::Text(text))) => {
                    ctx.stats.frames_in.fetch_add(1, Relaxed);
                    if let Ok(Frame::Reconnect(r)) = serde_json::from_str::<Frame>(&text) {
                        pause(r.after_ms).await;
                        return Held::Lost;
                    }
                }
                Some(Ok(_)) => {}
                Some(Err(_)) | None => {
                    ctx.stats.close("eof");
                    return finish_close(ctx, mode, silent, None, stall_until.is_some());
                }
            },
            _ = tick.tick() => {
                if ctx.hard_stopping() {
                    let _ = ws.close(None).await;
                    return Held::Stop;
                }
                if matches!(mode, Mode::Watch | Mode::Slow) && subscribed.len() < match (mode, silent) {
                    (Mode::Slow, false) => 16,
                    _ => 1,
                } {
                    let live = ctx.ledger().live_ids(64);
                    if !live.is_empty() {
                        let id = live[rng.below(live.len())].clone();
                        if !subscribed.contains(&id) {
                            if ws.send(Message::text(frames::sub(&id))).await.is_err() {
                                return Held::Lost;
                            }
                            subscribed.push(id);
                        }
                    }
                }
                if mode == Mode::Slow {
                    if stall_until.is_none() && !subscribed.is_empty() {
                        ctx.stats.slow_stalled.fetch_add(1, Relaxed);
                        if silent {
                            ctx.stats.silent_stalled.fetch_add(1, Relaxed);
                        }
                        stall_until = Some(Instant::now() + Duration::from_millis(ctx.cfg.stall_ms));
                    } else if stall_until.is_none() && began.elapsed() > Duration::from_secs(60) {
                        ctx.stats.slow_closed_other.fetch_add(1, Relaxed);
                        return Held::SlowDone;
                    }
                    if let Some(until) = stall_until {
                        if Instant::now() < until {
                            if let Some(id) = subscribed.first().filter(|_| !silent) {
                                for _ in 0..5 {
                                    if ws.send(Message::text(frames::resync(id, 0))).await.is_err() {
                                        return Held::Lost;
                                    }
                                }
                            }
                        } else {
                            let deadline = *check_at.get_or_insert(Instant::now() + Duration::from_secs(10));
                            if Instant::now() >= deadline {
                                ctx.stats.slow_not_closed.fetch_add(1, Relaxed);
                                if silent {
                                    ctx.stats.silent_not_closed.fetch_add(1, Relaxed);
                                }
                                return Held::SlowDone;
                            }
                        }
                    }
                }
            }
            _ = heartbeat.tick() => {
                if silent && stall_until.is_some_and(|t| Instant::now() < t) {
                    continue;
                }
                if ws.send(Message::text(frames::heartbeat())).await.is_err() {
                    return Held::Lost;
                }
            }
            changed = storm_rx.changed() => {
                if changed.is_ok() {
                    let generation = *storm_rx.borrow_and_update();
                    if generation != *storm_seen {
                        *storm_seen = generation;
                        let window = ctx.storm_window_ms.load(Relaxed);
                        return Held::Storm(rng.range(0, window));
                    }
                }
            }
        }
    }
}

fn finish_close(ctx: &Ctx, mode: Mode, silent: bool, code: Option<u16>, was_stalled: bool) -> Held {
    match mode {
        Mode::Slow => {
            let (total, silent_count) = if code == Some(4408) {
                (&ctx.stats.slow_closed_4408, &ctx.stats.silent_closed_4408)
            } else {
                (&ctx.stats.slow_closed_other, &ctx.stats.silent_closed_other)
            };
            total.fetch_add(1, Relaxed);
            if silent {
                silent_count.fetch_add(1, Relaxed);
            }
            Held::SlowDone
        }
        Mode::Idle | Mode::Watch => {
            if !ctx.hard_stopping() {
                ctx.stats.idle_unexpected_closes.fetch_add(1, Relaxed);
                if code == Some(4408) && !was_stalled {
                    ctx.stats.unexpected_4408.fetch_add(1, Relaxed);
                }
            }
            Held::Lost
        }
    }
}

// ---- guests (`/watch`, D-52) ------------------------------------------------------------

/// What the guests of an audience run share: the game every hot guest watches, the other live
/// rated games, the games seen ending, and the counters of the report.
#[derive(Default)]
pub struct Audience {
    pub hot: Mutex<Option<String>>,
    pub spread: Mutex<Vec<String>>,
    pub ended: Mutex<Ended>,
    pub stats: GuestStats,
}

/// Games a guest saw end, once each, in the order they ended.
#[derive(Default)]
pub struct Ended {
    pub set: HashSet<String>,
    pub order: Vec<(String, Instant)>,
}

impl Audience {
    fn ended(&self, game: &str) {
        let mut ended = self.ended.lock().unwrap_or_else(PoisonError::into_inner);
        if ended.set.insert(game.to_owned()) {
            ended.order.push((game.to_owned(), Instant::now()));
        }
    }

    pub fn has_ended(&self, game: &str) -> bool {
        self.ended
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .set
            .contains(game)
    }
}

#[derive(Default)]
pub struct GuestStats {
    pub open: AtomicI64,
    pub open_peak: AtomicI64,
    pub connects: AtomicU64,
    pub connect_failures: AtomicU64,
    /// `503` before the upgrade or `4503` after it.
    pub refused: AtomicU64,
    pub frames: AtomicU64,
    pub parse_errors: AtomicU64,
    /// `v` gaps, duplicates and events before `full`, per guest and game.
    pub violations: AtomicU64,
    pub examples: Mutex<Vec<String>>,
    /// From a `move` frame's `ts` to its receipt.
    pub fanout_hot: Hist,
    pub fanout_all: Hist,
    pub closes: Mutex<BTreeMap<String, u64>>,
    pub closed_4408: AtomicU64,
    pub errs: Mutex<BTreeMap<String, u64>>,
    /// Hot guests that got the `full` of their first game, and how long after they started to
    /// connect.
    pub storm_full: AtomicU64,
    pub storm_full_ms: Hist,
}

impl GuestStats {
    fn violation(&self, detail: String) {
        self.violations.fetch_add(1, Relaxed);
        let mut examples = self.examples.lock().unwrap_or_else(PoisonError::into_inner);
        if examples.len() < 20 {
            examples.push(detail);
        }
    }

    fn close(&self, code: Option<u16>) {
        bump(
            &self.closes,
            &code.map_or("eof".to_owned(), |c| c.to_string()),
        );
        match code {
            Some(4408) => {
                self.closed_4408.fetch_add(1, Relaxed);
            }
            Some(4503) => {
                self.refused.fetch_add(1, Relaxed);
            }
            _ => {}
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum GuestRole {
    /// Watches [`Audience::hot`]; all of them join at once (the join storm).
    Hot,
    /// Watches one of [`Audience::spread`] at random and moves on when it ends.
    Spread,
}

/// A refused `/watch` socket or one closed before its `hello`: the close code, if any.
pub async fn guest_hello(ws: &mut Ws) -> Result<u64, Option<u16>> {
    let wait = async {
        loop {
            match ws.next().await {
                Some(Ok(Message::Text(text))) => {
                    if let Ok(Frame::Hello(hello)) = serde_json::from_str::<Frame>(&text)
                        && hello.guest
                    {
                        return Ok(hello.hb);
                    }
                }
                Some(Ok(Message::Close(frame))) => return Err(frame.map(|f| u16::from(f.code))),
                Some(Ok(_)) => {}
                Some(Err(_)) | None => return Err(None),
            }
        }
    };
    tokio::time::timeout(Duration::from_secs(8), wait)
        .await
        .unwrap_or(Err(None))
}

/// Runs one guest socket until the run is stopped, reconnecting when it is lost.
pub async fn guest(ctx: Arc<Ctx>, aud: Arc<Audience>, id: u64, role: GuestRole) {
    let mut rng = Rng::new(mix(ctx.cfg.seed, id, 6));
    let s = &aud.stats;
    let mut storm = role == GuestRole::Hot;
    let mut failures = 0u32;
    while !ctx.hard_stopping() {
        let begun = Instant::now();
        let opened = match open_at(&ctx.target, "/watch", None).await {
            Ok(mut ws) => match guest_hello(&mut ws).await {
                Ok(hb) => Ok((ws, hb)),
                Err(code) => {
                    s.close(code);
                    Err(code == Some(4503))
                }
            },
            Err(OpenError::Status(503)) => {
                s.refused.fetch_add(1, Relaxed);
                Err(true)
            }
            Err(_) => Err(false),
        };
        let (mut ws, hb) = match opened {
            Ok(pair) => pair,
            Err(refused) => {
                if !refused {
                    s.connect_failures.fetch_add(1, Relaxed);
                }
                failures += 1;
                pause(rng.range(
                    0,
                    (ctx.cfg.backoff_base_ms << failures.min(8)).min(ctx.cfg.backoff_cap_ms),
                ))
                .await;
                continue;
            }
        };
        failures = 0;
        s.connects.fetch_add(1, Relaxed);
        let now = s.open.fetch_add(1, Relaxed) + 1;
        s.open_peak.fetch_max(now, Relaxed);
        let storm_from = std::mem::take(&mut storm).then_some(begun);
        let outcome = watch_games(&ctx, &aud, &mut ws, id, role, hb, storm_from, &mut rng).await;
        s.open.fetch_sub(1, Relaxed);
        match outcome {
            Held::Stop => return,
            Held::Storm(delay) => pause(delay).await,
            _ => pause(rng.range(50, 500)).await,
        }
    }
}

struct Watching {
    g: String,
    v: Option<u32>,
    /// Ended, gone or refused: a spread guest moves on.
    over: bool,
}

#[allow(clippy::too_many_arguments)]
async fn watch_games(
    ctx: &Arc<Ctx>,
    aud: &Audience,
    ws: &mut Ws,
    id: u64,
    role: GuestRole,
    hb_ms: u64,
    mut storm_from: Option<Instant>,
    rng: &mut Rng,
) -> Held {
    let s = &aud.stats;
    let mut heartbeat = interval(Duration::from_millis(hb_ms.clamp(1_000, 30_000)));
    heartbeat.tick().await;
    let mut tick = interval(Duration::from_millis(250));
    let mut cur: Option<Watching> = None;
    loop {
        tokio::select! {
            message = ws.next() => match message {
                Some(Ok(Message::Close(frame))) => {
                    s.close(frame.map(|f| u16::from(f.code)));
                    return if ctx.hard_stopping() { Held::Stop } else { Held::Lost };
                }
                Some(Ok(Message::Text(text))) => {
                    s.frames.fetch_add(1, Relaxed);
                    let Ok(frame) = serde_json::from_str::<Frame>(&text) else {
                        s.parse_errors.fetch_add(1, Relaxed);
                        continue;
                    };
                    if let Frame::Reconnect(r) = frame {
                        return Held::Storm(r.after_ms);
                    }
                    if let Some(w) = cur.as_mut() {
                        on_guest_frame(aud, w, frame, id, role, &mut storm_from);
                    }
                }
                Some(Ok(_)) => {}
                Some(Err(_)) | None => {
                    s.close(None);
                    return if ctx.hard_stopping() { Held::Stop } else { Held::Lost };
                }
            },
            _ = tick.tick() => {
                if ctx.hard_stopping() {
                    let _ = ws.close(None).await;
                    return Held::Stop;
                }
                let want = match role {
                    GuestRole::Hot => aud.hot.lock().unwrap_or_else(PoisonError::into_inner).clone(),
                    GuestRole::Spread => match &cur {
                        Some(w) if !w.over => Some(w.g.clone()),
                        _ => {
                            let spread = aud.spread.lock().unwrap_or_else(PoisonError::into_inner);
                            let fresh: Vec<&String> = spread
                                .iter()
                                .filter(|g| cur.as_ref().is_none_or(|w| w.g != **g))
                                .collect();
                            (!fresh.is_empty()).then(|| fresh[rng.below(fresh.len())].clone())
                        }
                    },
                };
                if want.is_some() && want.as_ref() != cur.as_ref().map(|w| &w.g) {
                    if let Some(old) = cur.take()
                        && ws.send(Message::text(frames::unsub(&old.g))).await.is_err()
                    {
                        return Held::Lost;
                    }
                    if let Some(g) = want {
                        if ws.send(Message::text(frames::sub(&g))).await.is_err() {
                            return Held::Lost;
                        }
                        cur = Some(Watching { g, v: None, over: false });
                    }
                }
            }
            _ = heartbeat.tick() => {
                if ws.send(Message::text(frames::heartbeat())).await.is_err() {
                    return Held::Lost;
                }
            }
        }
    }
}

/// One frame for the game a guest watches: the `v` order, the fan-out time and the end.
fn on_guest_frame(
    aud: &Audience,
    w: &mut Watching,
    frame: Frame,
    id: u64,
    role: GuestRole,
    storm_from: &mut Option<Instant>,
) {
    let s = &aud.stats;
    let step = |g: &str, v: u32, w: &mut Watching| {
        if g != w.g {
            return false;
        }
        match w.v {
            None => s.violation(format!("guest {id} game {g}: event v {v} before full")),
            Some(last) if v == last + 1 => {}
            Some(last) if v <= last => {
                s.violation(format!("guest {id} game {g}: duplicate v {v} after {last}"));
            }
            Some(last) => s.violation(format!("guest {id} game {g}: gap, v {v} after {last}")),
        }
        w.v = Some(w.v.map_or(v, |last| last.max(v)));
        true
    };
    match frame {
        Frame::Full(f) if f.g == w.g => {
            if let Some(last) = w.v.filter(|last| f.v < *last) {
                s.violation(format!(
                    "guest {id} game {}: full v {} after {last}",
                    f.g, f.v
                ));
            }
            w.v = Some(f.v);
            if let Some(from) = storm_from.take() {
                s.storm_full.fetch_add(1, Relaxed);
                s.storm_full_ms.record(from.elapsed());
            }
            if is_end_status(&f.st) {
                w.over = true;
                aud.ended(&f.g);
            }
        }
        Frame::Move(m) => {
            if step(&m.g, m.v, w) && m.ts > 0 {
                let lag = Duration::from_millis(unix_ms().saturating_sub(m.ts));
                s.fanout_all.record(lag);
                if role == GuestRole::Hot {
                    s.fanout_hot.record(lag);
                }
            }
        }
        Frame::Offer(o) => {
            step(&o.g, o.v, w);
        }
        Frame::End(e) if e.g == w.g => {
            if !e.arch {
                step(&e.g, e.v, w);
            }
            w.over = true;
            aud.ended(&e.g);
        }
        Frame::Err(e) => {
            bump(&s.errs, &e.c);
            if e.g.as_deref() == Some(w.g.as_str())
                && matches!(e.c.as_str(), "gone" | "private" | "capacity")
            {
                w.over = true;
            }
        }
        _ => {}
    }
}
