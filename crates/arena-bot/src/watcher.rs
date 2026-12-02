//! Sockets that do not play: idle ones (heartbeat only), spectators, and slow readers that stop
//! reading while the server keeps sending.

use std::sync::Arc;
use std::sync::atomic::Ordering::Relaxed;
use std::time::{Duration, Instant};

use futures_util::{SinkExt, StreamExt};
use tokio::time::interval;
use tokio_tungstenite::tungstenite::Message;

use crate::ctx::Ctx;
use crate::frames::{self, Frame};
use crate::net::{Ws, login, open};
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
