//! The lobby (`docs/ARCHITECTURE.md` §7, D-08): quick pairing, seeks and friend challenges, and
//! the only creator of games, which makes "one live game per user" race-free.
//!
//! * Sockets send [`LobbyMsg`]s through a bounded channel with `try_send`; a full queue is
//!   answered `err busy` on the socket, the socket task never waits.
//! * [`LiveSet`] is the index of users in a live game. The lobby adds a game when it sends the
//!   `CreateGame`; shard notices remove it and start-up adds the recovered games before the
//!   listener opens. A finished game frees its players only when its `End` record is committed
//!   (`Notice::EndDurable`, the same commit that releases the `end` frame), so no new game of
//!   theirs can reach the journal before that `End` and a crash never recovers two live games
//!   for one user (D-59). A refused creation or recovery frees them at once: nothing of that
//!   game is live. It implements [`LiveGames`], so shedding admits the sockets of players.
//! * [`run`] is the task: it reads ratings (cache first, `Reader::rating` with a timeout,
//!   otherwise the ticket's hint), steps the pure state machine in `core`, sends the frames and
//!   the shard inputs, and runs a pairing wave every `lobby.wave_ms`.
//!
//! Challenges, seeks, rematch slots and the rating cache live in memory only: a restart
//! forgets seeks, friend links and rematch offers (`docs/PROTOCOL.md` §7).

mod state;
mod tc;

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering::Relaxed};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::Duration;

use arena_core::glicko2::{RATING_FLOOR, RATING_MAX};
use arena_core::ids::GameIdGen;
use arena_store::Reader;
use tokio::sync::{mpsc, watch};
use tokio::task::JoinHandle;
use tokio::time::{Instant, MissedTickBehavior, interval, timeout};

pub use self::state::{
    Cx, Finished, Gated, Lobby, NewGame, Origin, Out, Party, Peek, Rated, Req, To, Who,
};
pub use self::tc::{MAX_INC_S, MAX_INITIAL_S, MIN_INITIAL_S, Perf, TimeControl};
use crate::config::LobbySection;
use crate::conn::{ConnCtx, LiveGames, unix_ms};
use crate::registry::NoticeHandler;
use crate::shard::{CreateGame, Input, Notice, PlayerInit, shard_of};
use crate::supervisor::CoreGuard;
use crate::wire::ErrCode;

/// What a socket asks of the lobby. The user, name and rating hint come from the verified
/// ticket, never from the frame.
#[derive(Debug)]
pub enum LobbyMsg {
    Seek {
        who: Who,
        req: Req,
    },
    SeekCancel {
        who: Who,
    },
    Challenge {
        who: Who,
        to: Option<u64>,
        req: Req,
    },
    Accept {
        who: Who,
        token: [u8; 16],
    },
    /// A game the lobby created was refused by its shard: tell both players.
    Refused {
        users: [u64; 2],
    },
    /// A game's `End` is committed: its players are free and may rematch (`Notice::EndDurable`).
    GameEnded(Finished),
    RematchOffer {
        who: Who,
        game: u64,
    },
    RematchAccept {
        who: Who,
        game: u64,
    },
    RematchDecline {
        who: Who,
        game: u64,
    },
}

/// The sending side held by the socket layer.
#[derive(Clone)]
pub struct LobbyHandle {
    tx: mpsc::Sender<LobbyMsg>,
    pub stats: Arc<LobbyStats>,
}

impl LobbyHandle {
    /// The raw queue, for the shards' notice handler.
    pub fn sender(&self) -> mpsc::Sender<LobbyMsg> {
        self.tx.clone()
    }

    /// Queues `msg` without waiting; false when the queue is full or the lobby is gone.
    pub fn submit(&self, msg: LobbyMsg) -> bool {
        match self.tx.try_send(msg) {
            Ok(()) => true,
            Err(mpsc::error::TrySendError::Full(_)) => {
                self.stats.queue_full_total.fetch_add(1, Relaxed);
                false
            }
            Err(mpsc::error::TrySendError::Closed(_)) => false,
        }
    }
}

/// The channel between the sockets and the lobby task.
pub fn channel(queue: usize, stats: Arc<LobbyStats>) -> (LobbyHandle, mpsc::Receiver<LobbyMsg>) {
    let (tx, rx) = mpsc::channel(queue);
    (LobbyHandle { tx, stats }, rx)
}

/// Counters and gauges of the lobby (`/metrics`, `GET /api/v1/live`).
#[derive(Default)]
pub struct LobbyStats {
    /// Seeks, pools and open challenges now (gauges).
    pub seeks: AtomicU64,
    pub pools: AtomicU64,
    pub challenges: AtomicU64,
    pub seeks_total: AtomicU64,
    pub seeks_expired_total: AtomicU64,
    pub challenges_total: AtomicU64,
    /// Pairs the waves made, and every game the lobby created.
    pub pairs_total: AtomicU64,
    pub games_total: AtomicU64,
    pub challenge_games_total: AtomicU64,
    /// Open rematch slots (gauge), rematch games created, and slots that could not be opened
    /// (lobby queue full or `lobby.max_rematches` reached).
    pub rematches: AtomicU64,
    pub rematch_games_total: AtomicU64,
    pub rematch_lost_total: AtomicU64,
    /// A game that could not be created or reached no shard.
    pub create_failed_total: AtomicU64,
    /// A socket request dropped because the lobby queue was full.
    pub queue_full_total: AtomicU64,
    /// Candidate rated pairs the same-network rules refused (`pairing::Skipped`), counted in
    /// every wave the two keep waiting.
    pub skipped_network_total: AtomicU64,
    pub skipped_device_total: AtomicU64,
    /// `lobby.same_network_rated` as the waves apply it now: set from the configuration at start
    /// and again on SIGHUP (`reload::apply_lobby`), exported as a 0/1 gauge.
    pub same_network_rated: AtomicBool,
    /// Refusals by code, in [`REFUSALS`] order.
    pub refused_total: [AtomicU64; REFUSALS.len()],
}

const REFUSALS: [ErrCode; 8] = [
    ErrCode::Busy,
    ErrCode::AlreadyPlaying,
    ErrCode::BadTimeControl,
    ErrCode::RateLimited,
    ErrCode::NoSuchChallenge,
    ErrCode::NoRematch,
    ErrCode::NoOffer,
    ErrCode::Cooldown,
];

impl LobbyStats {
    pub fn refused(&self, code: ErrCode) {
        if let Some(i) = REFUSALS.iter().position(|c| *c == code) {
            self.refused_total[i].fetch_add(1, Relaxed);
        }
    }

    /// Every series with its value, as `Metrics::visit` does.
    pub fn visit(
        &self,
        mut f: impl FnMut(&'static str, Option<(&'static str, &'static str)>, u64),
    ) {
        let plain: [(&'static str, &AtomicU64); 14] = [
            ("arena_lobby_seeks", &self.seeks),
            ("arena_lobby_pools", &self.pools),
            ("arena_lobby_challenges", &self.challenges),
            ("arena_lobby_seeks_total", &self.seeks_total),
            ("arena_lobby_seeks_expired_total", &self.seeks_expired_total),
            ("arena_lobby_challenges_total", &self.challenges_total),
            ("arena_lobby_pairs_total", &self.pairs_total),
            ("arena_lobby_games_total", &self.games_total),
            (
                "arena_lobby_challenge_games_total",
                &self.challenge_games_total,
            ),
            ("arena_lobby_rematches", &self.rematches),
            ("arena_lobby_rematch_games_total", &self.rematch_games_total),
            ("arena_lobby_rematch_lost_total", &self.rematch_lost_total),
            ("arena_lobby_create_failed_total", &self.create_failed_total),
            ("arena_lobby_queue_full_total", &self.queue_full_total),
        ];
        for (name, counter) in plain {
            f(name, None, counter.load(Relaxed));
        }
        f(
            "arena_lobby_same_network_rated",
            None,
            u64::from(self.same_network_rated.load(Relaxed)),
        );
        for (rule, counter) in [
            ("network", &self.skipped_network_total),
            ("device", &self.skipped_device_total),
        ] {
            f(
                "arena_lobby_pairs_skipped_total",
                Some(("rule", rule)),
                counter.load(Relaxed),
            );
        }
        for (code, counter) in REFUSALS.iter().zip(&self.refused_total) {
            f(
                "arena_lobby_refused_total",
                Some(("code", code.as_str())),
                counter.load(Relaxed),
            );
        }
    }
}

#[derive(Default)]
struct LiveInner {
    by_user: HashMap<u64, u64>,
    by_game: HashMap<u64, (u64, u64)>,
}

/// Users that hold a live game, and which game. Bounded by the number of live games.
#[derive(Default)]
pub struct LiveSet {
    inner: Mutex<LiveInner>,
}

impl LiveSet {
    fn lock(&self) -> MutexGuard<'_, LiveInner> {
        self.inner.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Registers a game the lobby is about to create; false (and nothing changes) when either
    /// player already holds one or the two are the same user.
    pub fn try_begin(&self, game: u64, white: u64, black: u64) -> bool {
        let mut inner = self.lock();
        if white == black
            || inner.by_user.contains_key(&white)
            || inner.by_user.contains_key(&black)
            || inner.by_game.contains_key(&game)
        {
            return false;
        }
        inner.by_user.insert(white, game);
        inner.by_user.insert(black, game);
        inner.by_game.insert(game, (white, black));
        true
    }

    /// Registers a game the journal gave back. Never refuses: the games exist.
    pub fn begin_recovered(&self, game: u64, white: u64, black: u64) {
        let mut inner = self.lock();
        inner.by_user.insert(white, game);
        inner.by_user.insert(black, game);
        inner.by_game.insert(game, (white, black));
    }

    /// The game is over (or never started): frees its players. Its players if it was known.
    pub fn end(&self, game: u64) -> Option<(u64, u64)> {
        let mut inner = self.lock();
        let players = inner.by_game.remove(&game)?;
        for user in [players.0, players.1] {
            if inner.by_user.get(&user) == Some(&game) {
                inner.by_user.remove(&user);
            }
        }
        Some(players)
    }

    pub fn contains(&self, user: u64) -> bool {
        self.lock().by_user.contains_key(&user)
    }

    pub fn game_of(&self, user: u64) -> Option<u64> {
        self.lock().by_user.get(&user).copied()
    }

    /// Live games in the index.
    pub fn games(&self) -> usize {
        self.lock().by_game.len()
    }
}

impl LiveGames for LiveSet {
    fn has_live_game(&self, user: u64) -> bool {
        self.contains(user)
    }

    fn live_game(&self, user: u64) -> Option<u64> {
        self.game_of(user)
    }
}

/// The shards' notices as the lobby needs them: a game whose `End` is committed (or
/// quarantined, D-31) frees its players and opens its rematch slot (`try_send`: a full queue
/// loses the slot and counts it, the players are free all the same); a refused creation or a
/// refused or failed recovery frees them at once, and a refused creation is also reported to the
/// lobby, which tells them. Every path frees through [`LiveSet::end`], which acts once per game.
/// `inner` sees every notice afterwards.
pub fn notice_handler(
    live: Arc<LiveSet>,
    lobby: mpsc::Sender<LobbyMsg>,
    stats: Arc<LobbyStats>,
    inner: NoticeHandler,
) -> NoticeHandler {
    Arc::new(move |notice| {
        match &notice {
            Notice::RecoverRefused { game_id, .. } | Notice::RecoverFailed { game_id, .. } => {
                live.end(*game_id);
            }
            Notice::CreateRefused { game_id, .. } => {
                if let Some((white, black)) = live.end(*game_id) {
                    let _ = lobby.try_send(LobbyMsg::Refused {
                        users: [white, black],
                    });
                }
            }
            Notice::EndDurable {
                game_id,
                white,
                black,
                initial_cs,
                increment_cs,
                rated,
            } => {
                live.end(*game_id);
                let done = Finished {
                    game: *game_id,
                    white: *white,
                    black: *black,
                    initial_cs: *initial_cs,
                    increment_cs: *increment_cs,
                    rated: *rated,
                };
                if lobby.try_send(LobbyMsg::GameEnded(done)).is_err() {
                    stats.rematch_lost_total.fetch_add(1, Relaxed);
                }
            }
            _ => {}
        }
        inner(notice);
    })
}

/// What the task needs besides its channel.
pub struct LobbyDeps {
    pub cfg: LobbySection,
    pub live: Arc<LiveSet>,
    pub ids: Arc<Mutex<GameIdGen>>,
    pub stats: Arc<LobbyStats>,
    pub ctx: Arc<ConnCtx>,
    /// `None` with the in-memory journal: every rating is the ticket's hint.
    pub reader: Option<Arc<Reader>>,
}

/// The running task.
pub struct LobbyTask {
    stop: watch::Sender<bool>,
    handle: JoinHandle<()>,
}

impl LobbyTask {
    /// Stops the task (before the shards drain, so no game is created during a shutdown).
    pub async fn stop(self) {
        let _ = self.stop.send(true);
        let _ = self.handle.await;
    }

    /// Ends the task without waiting for it.
    pub fn abort(&self) {
        self.handle.abort();
    }
}

/// Starts the lobby task; `guard` reports its death to the supervisor.
pub fn spawn(deps: LobbyDeps, rx: mpsc::Receiver<LobbyMsg>, guard: CoreGuard) -> LobbyTask {
    let (stop, stopped) = watch::channel(false);
    let handle = tokio::spawn(async move {
        let _guard = guard;
        run(deps, rx, stopped).await;
    });
    LobbyTask { stop, handle }
}

struct Runner {
    core: Lobby,
    deps: LobbyDeps,
    started: Instant,
}

async fn run(
    deps: LobbyDeps,
    mut rx: mpsc::Receiver<LobbyMsg>,
    mut stopped: watch::Receiver<bool>,
) {
    let mut tick = interval(Duration::from_millis(deps.cfg.wave_ms));
    tick.set_missed_tick_behavior(MissedTickBehavior::Delay);
    let core = Lobby::new(
        deps.cfg.clone(),
        Arc::clone(&deps.live),
        Arc::clone(&deps.ids),
        Arc::clone(&deps.stats),
    );
    let mut runner = Runner {
        core,
        deps,
        started: Instant::now(),
    };
    loop {
        tokio::select! {
            biased;
            // The guard `wait_for` returns is not `Send`: keep it out of the select.
            () = async { let _ = stopped.wait_for(|s| *s).await; } => return,
            msg = rx.recv() => match msg {
                Some(msg) => runner.handle(msg).await,
                None => return,
            },
            _ = tick.tick() => runner.wave(),
        }
    }
}

impl Runner {
    fn cx(&self) -> Cx {
        let admission = &self.deps.ctx.admission;
        Cx {
            now_ms: u64::try_from(self.started.elapsed().as_millis()).unwrap_or(u64::MAX),
            unix_ms: unix_ms(),
            shedding: admission.is_shedding_games() || admission.is_draining(),
        }
    }

    fn wave(&mut self) {
        let mut out = Vec::new();
        let cx = self.cx();
        self.core.wave(&cx, &mut out);
        self.execute(out);
    }

    async fn handle(&mut self, msg: LobbyMsg) {
        let mut out = Vec::new();
        match msg {
            LobbyMsg::Seek { who, req } => match self.core.gate_seek(&self.cx(), &who, req) {
                Err(code) => out.push(Lobby::refusal(&who, code)),
                Ok(gated) => {
                    let rated = self.rating(who.user, who.hint, gated.tc.perf()).await;
                    self.core.add_seek(&self.cx(), &who, gated, rated, &mut out);
                }
            },
            LobbyMsg::SeekCancel { who } => self.core.seek_cancel(&who, &mut out),
            LobbyMsg::Challenge { who, to, req } => {
                match self.core.gate_challenge(&self.cx(), &who, req) {
                    Err(code) => out.push(Lobby::refusal(&who, code)),
                    Ok(gated) => self
                        .core
                        .create_challenge(&self.cx(), &who, to, gated, &mut out),
                }
            }
            LobbyMsg::Accept { who, token } => {
                match self.core.gate_accept(&self.cx(), &who, &token) {
                    Err(code) => out.push(Lobby::refusal(&who, code)),
                    Ok(peek) => {
                        let creator = self
                            .rating(peek.creator, peek.creator_hint, peek.perf)
                            .await;
                        let acceptor = self.rating(who.user, who.hint, peek.perf).await;
                        self.core
                            .accept(&self.cx(), &who, &token, creator, acceptor, &mut out);
                    }
                }
            }
            LobbyMsg::Refused { users } => Lobby::refused(users, &mut out),
            LobbyMsg::GameEnded(done) => self.core.game_ended(&self.cx(), done),
            LobbyMsg::RematchOffer { who, game } => {
                match self.core.rematch_offer(&self.cx(), &who, game, &mut out) {
                    Err(code) => out.push(Lobby::refusal(&who, code)),
                    Ok(None) => {}
                    Ok(Some(peek)) => self.rematch_accept(&who, game, peek, &mut out).await,
                }
            }
            LobbyMsg::RematchAccept { who, game } => {
                match self.core.gate_rematch_accept(&self.cx(), &who, game) {
                    Err(code) => out.push(Lobby::refusal(&who, code)),
                    Ok(peek) => self.rematch_accept(&who, game, peek, &mut out).await,
                }
            }
            LobbyMsg::RematchDecline { who, game } => {
                if let Err(code) = self.core.rematch_decline(&self.cx(), &who, game, &mut out) {
                    out.push(Lobby::refusal(&who, code));
                }
            }
        }
        self.execute(out);
    }

    /// Reads the two ratings of an accepted rematch and creates the game.
    async fn rematch_accept(&mut self, who: &Who, game: u64, peek: Peek, out: &mut Vec<Out>) {
        let offerer = self
            .rating(peek.creator, peek.creator_hint, peek.perf)
            .await;
        let acceptor = self.rating(who.user, who.hint, peek.perf).await;
        self.core
            .rematch_accept(&self.cx(), who, game, offerer, acceptor, out);
    }

    /// The user's rating in `perf`: the cache, else the stored row, else (a new user, or a
    /// read that failed) the ticket's hint, which is only cached when it is the truth.
    async fn rating(&mut self, user: u64, hint: i16, perf: Perf) -> Rated {
        let now_ms = self.cx().now_ms;
        if let Some(rated) = self.core.cached_rating(user, perf, now_ms) {
            return rated;
        }
        let seed = Rated {
            rating: hint.clamp(RATING_FLOOR as i16, RATING_MAX as i16),
            provisional: true,
        };
        let Some(reader) = &self.deps.reader else {
            return seed;
        };
        let wait = Duration::from_millis(self.deps.cfg.rating_timeout_ms);
        let rated = match timeout(wait, reader.rating(user, perf.code())).await {
            Ok(Ok(Some(row))) => Rated {
                rating: row.display(),
                provisional: row.is_provisional(),
            },
            Ok(Ok(None)) => seed,
            Ok(Err(error)) => {
                tracing::warn!(%error, "rating read failed; seeding from the ticket hint");
                return seed;
            }
            Err(_) => {
                tracing::warn!("rating read timed out; seeding from the ticket hint");
                return seed;
            }
        };
        self.core.cache_rating(user, perf, rated, self.cx().now_ms);
        rated
    }

    fn send_to(&self, to: To, bytes: &bytes::Bytes) {
        let registry = &self.deps.ctx.registry;
        let conn = match to {
            To::Conn(conn) => Some(conn),
            To::User(user) => registry.newest_conn(user),
        };
        if let Some(conn) = conn {
            let _ = registry.try_send(conn, bytes);
        }
    }

    fn execute(&self, out: Vec<Out>) {
        for item in out {
            match item {
                Out::Frame { to, bytes } => self.send_to(to, &bytes),
                Out::Create(game) => self.dispatch(*game),
            }
        }
    }

    /// Sends the game to its shard without waiting. A shard that cannot take it frees the
    /// players again and they are told.
    fn dispatch(&self, game: NewGame) {
        let ctx = &self.deps.ctx;
        let id = game.header.game_id;
        let player = |p: Party| PlayerInit {
            conn: ctx.registry.newest_conn(p.user),
            name: p.name,
            rating: p.rating,
        };
        let users = [game.white.user, game.black.user];
        let input = Input::CreateGame(Box::new(CreateGame {
            header: game.header,
            white: player(game.white),
            black: player(game.black),
        }));
        let count = u32::try_from(ctx.shards.len()).unwrap_or(u32::MAX);
        let sent = ctx
            .shards
            .get(shard_of(id, count) as usize)
            .is_some_and(|tx| tx.try_send(input).is_ok());
        if !sent {
            tracing::error!("a shard did not take a new game; its players are freed");
            self.deps.live.end(id);
            self.deps.stats.create_failed_total.fetch_add(1, Relaxed);
            let mut out = Vec::new();
            Lobby::refused(users, &mut out);
            for item in out {
                if let Out::Frame { to, bytes } = item {
                    self.send_to(to, &bytes);
                }
            }
        }
    }
}
