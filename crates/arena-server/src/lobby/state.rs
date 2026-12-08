//! The lobby's state machine: pools of seeks, friend challenges, rate limits, the rating cache.
//! No I/O and no clock reads: the caller passes the time in a [`Cx`], so tests drive it with a
//! fake clock. The task around it (`lobby::run`) reads ratings, sends frames and creates games.
//!
//! Requests that need a rating come in two steps so the task never reads a rating for a request
//! that is refused: `gate_*` checks rate, range, caps and "already playing" (and spends the
//! rate), the task then reads the ratings it needs, and `add_seek`, `create_challenge` or
//! `accept` completes it.

use std::collections::{HashMap, VecDeque};
use std::fmt;
use std::sync::atomic::Ordering::Relaxed;
use std::sync::{Arc, Mutex, PoisonError};

use arena_core::codec::{CreateRec, FLAG_CHALLENGE};
use arena_core::ids::GameIdGen;
use arena_core::pairing::{self, ColorPref, Seek};
use bytes::{Bytes, BytesMut};
use rand::rngs::StdRng;
use rand::{RngExt, SeedableRng};

use super::tc::{Perf, TimeControl};
use super::{LiveSet, LobbyStats};
use crate::auth::hex_encode;
use crate::config::LobbySection;
use crate::shard::ConnRef;
use crate::wire::{self, ErrCode};

mod rematch;

pub use self::rematch::Finished;

/// A rating is read again after this long.
const RATING_TTL_MS: u64 = 10_000;
/// Rating cache entries; a full cache is emptied (a miss only costs one read).
const RATING_CACHE_CAP: usize = 100_000;
/// Who a user played last (colour balance, rematch block), for this long.
const LAST_GAME_TTL_MS: u64 = 3_600_000;
const LAST_GAME_CAP: usize = 100_000;
/// The window of the per-user request limit.
const RATE_WINDOW_MS: u64 = 60_000;

/// The time of one call: `now_ms` is monotonic (waits, expiry), `unix_ms` is the wall clock
/// (game ids, `start_ms`, the expiry told to a client).
#[derive(Clone, Copy, Debug)]
pub struct Cx {
    pub now_ms: u64,
    pub unix_ms: u64,
    /// No new games: the journal sheds or the server drains.
    pub shedding: bool,
}

/// The authenticated user behind a request and the socket to answer on.
#[derive(Clone, Debug)]
pub struct Who {
    pub conn: ConnRef,
    pub user: u64,
    pub name: Arc<str>,
    /// The ticket's rating hint: seeds the rating of a user without a rating row.
    pub hint: i16,
    pub origin: Origin,
}

/// Where a request comes from, for the same-network rule of rated pools (D-60): salted 64-bit
/// keys of the socket's address (the exact IPv4 address, the IPv6 /64, `Admitted::pairing_key`)
/// and of the ticket's device id (`dh`, `Admission::device_key`); 0 is unknown. Never the
/// address or the device id itself, and `Debug` shows neither key, so they stay out of logs.
#[derive(Clone, Copy, Default, PartialEq, Eq)]
pub struct Origin {
    pub addr: u64,
    pub device: u64,
}

impl fmt::Debug for Origin {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("Origin(..)")
    }
}

/// A seek or challenge as the client sent it (numbers not yet range checked).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Req {
    pub t: u32,
    pub i: u32,
    pub rated: bool,
    pub col: ColorPref,
}

/// A request that passed the gate.
#[derive(Clone, Copy, Debug)]
pub struct Gated {
    pub tc: TimeControl,
    pub rated: bool,
    pub col: ColorPref,
}

/// What the task must look up before it can complete an accept.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Peek {
    pub creator: u64,
    pub creator_hint: i16,
    pub perf: Perf,
}

/// A user's rating in one perf as the lobby pairs and names it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Rated {
    pub rating: i16,
    pub provisional: bool,
}

/// Where a frame goes: one socket, or whatever socket the user has now.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum To {
    Conn(ConnRef),
    User(u64),
}

#[derive(Clone, Debug)]
pub struct Party {
    pub user: u64,
    pub name: Arc<str>,
    pub rating: i16,
}

/// A game to create. The task turns it into `Input::CreateGame` with the players' sockets.
#[derive(Clone, Debug)]
pub struct NewGame {
    pub header: CreateRec,
    pub white: Party,
    pub black: Party,
}

#[derive(Debug)]
pub enum Out {
    Frame { to: To, bytes: Bytes },
    Create(Box<NewGame>),
}

type PoolKey = (TimeControl, bool);

#[derive(Clone, Debug)]
struct SeekEntry {
    user: u64,
    name: Arc<str>,
    rated: Rated,
    col: ColorPref,
    origin: Origin,
    joined_ms: u64,
    id: u64,
}

#[derive(Clone, Debug)]
struct Challenge {
    id: u64,
    creator: u64,
    creator_name: Arc<str>,
    creator_hint: i16,
    to: Option<u64>,
    tc: TimeControl,
    rated: bool,
    col: ColorPref,
    expires_ms: u64,
}

#[derive(Clone, Copy, Debug)]
struct Last {
    opponent: u64,
    color: pairing::Color,
    at_ms: u64,
}

pub struct Lobby {
    cfg: LobbySection,
    live: Arc<LiveSet>,
    ids: Arc<Mutex<GameIdGen>>,
    stats: Arc<LobbyStats>,
    pools: HashMap<PoolKey, Vec<SeekEntry>>,
    /// The pools each user waits in (at most `seeks_per_user`).
    by_user: HashMap<u64, Vec<PoolKey>>,
    seek_total: usize,
    challenges: HashMap<[u8; 16], Challenge>,
    challenges_by_user: HashMap<u64, usize>,
    /// Request times of the last minute, newest last, at most `rate_per_min` per user.
    rates: HashMap<u64, VecDeque<u64>>,
    ratings: HashMap<(u64, Perf), (Rated, u64)>,
    last: HashMap<u64, Last>,
    /// Rematch slots by the finished game's id, and the latest slot of each user.
    rematches: HashMap<u64, rematch::Slot>,
    rematch_by_user: HashMap<u64, u64>,
    next_id: u64,
    /// The coin of rated colours (D-61): seeded by the OS, [`Lobby::seed_coin`] for tests.
    coin: StdRng,
}

fn frame(write: impl FnOnce(&mut BytesMut)) -> Bytes {
    let mut buf = BytesMut::with_capacity(128);
    write(&mut buf);
    buf.freeze()
}

fn err_frame(code: ErrCode) -> Bytes {
    frame(|buf| wire::write_err(buf, None, code))
}

impl Lobby {
    pub fn new(
        cfg: LobbySection,
        live: Arc<LiveSet>,
        ids: Arc<Mutex<GameIdGen>>,
        stats: Arc<LobbyStats>,
    ) -> Self {
        stats
            .same_network_rated
            .store(cfg.same_network_rated, Relaxed);
        Self {
            cfg,
            live,
            ids,
            stats,
            pools: HashMap::new(),
            by_user: HashMap::new(),
            seek_total: 0,
            challenges: HashMap::new(),
            challenges_by_user: HashMap::new(),
            rates: HashMap::new(),
            ratings: HashMap::new(),
            last: HashMap::new(),
            rematches: HashMap::new(),
            rematch_by_user: HashMap::new(),
            next_id: 1,
            coin: rand::make_rng(),
        }
    }

    /// Seeds the coin of rated colours, so a test or a replay gets the same colours.
    pub fn seed_coin(&mut self, seed: u64) {
        self.coin = StdRng::seed_from_u64(seed);
    }

    pub fn seek_count(&self) -> usize {
        self.seek_total
    }

    pub fn challenge_count(&self) -> usize {
        self.challenges.len()
    }

    fn publish(&self) {
        self.stats.seeks.store(self.seek_total as u64, Relaxed);
        self.stats.pools.store(self.pools.len() as u64, Relaxed);
        self.stats
            .challenges
            .store(self.challenges.len() as u64, Relaxed);
        self.stats
            .rematches
            .store(self.rematches.len() as u64, Relaxed);
    }

    fn fresh_id(&mut self) -> u64 {
        let id = self.next_id;
        self.next_id += 1;
        id
    }

    fn refuse(&self, code: ErrCode) -> ErrCode {
        self.stats.refused(code);
        code
    }

    /// The reply to a refused request.
    pub fn refusal(who: &Who, code: ErrCode) -> Out {
        Out::Frame {
            to: To::Conn(who.conn),
            bytes: err_frame(code),
        }
    }

    // ---- ratings -------------------------------------------------------------------------

    /// The user's rating in `perf` if it was read within [`RATING_TTL_MS`].
    pub fn cached_rating(&self, user: u64, perf: Perf, now_ms: u64) -> Option<Rated> {
        self.ratings
            .get(&(user, perf))
            .filter(|(_, at)| now_ms.saturating_sub(*at) < RATING_TTL_MS)
            .map(|(rated, _)| *rated)
    }

    pub fn cache_rating(&mut self, user: u64, perf: Perf, rated: Rated, now_ms: u64) {
        if self.ratings.len() >= RATING_CACHE_CAP {
            self.ratings.clear();
        }
        self.ratings.insert((user, perf), (rated, now_ms));
    }

    // ---- gates ---------------------------------------------------------------------------

    /// Shedding and the per-user request limit; spends one request.
    fn gate_common(&mut self, cx: &Cx, user: u64) -> Result<(), ErrCode> {
        if cx.shedding {
            return Err(self.refuse(ErrCode::Busy));
        }
        let log = self.rates.entry(user).or_default();
        while log
            .front()
            .is_some_and(|&at| cx.now_ms.saturating_sub(at) >= RATE_WINDOW_MS)
        {
            log.pop_front();
        }
        if log.len() >= self.cfg.rate_per_min as usize {
            return Err(self.refuse(ErrCode::RateLimited));
        }
        log.push_back(cx.now_ms);
        Ok(())
    }

    fn gate_request(&mut self, cx: &Cx, user: u64, req: Req) -> Result<Gated, ErrCode> {
        self.gate_common(cx, user)?;
        let tc =
            TimeControl::new(req.t, req.i).ok_or_else(|| self.refuse(ErrCode::BadTimeControl))?;
        if self.live.contains(user) {
            return Err(self.refuse(ErrCode::AlreadyPlaying));
        }
        Ok(Gated {
            tc,
            rated: req.rated,
            col: req.col,
        })
    }

    pub fn gate_seek(&mut self, cx: &Cx, who: &Who, req: Req) -> Result<Gated, ErrCode> {
        let gated = self.gate_request(cx, who.user, req)?;
        let waiting = self.by_user.get(&who.user).map_or(0, Vec::len);
        let here = self
            .by_user
            .get(&who.user)
            .is_some_and(|keys| keys.contains(&(gated.tc, gated.rated)));
        if !here && (waiting >= self.cfg.seeks_per_user || self.seek_total >= self.cfg.max_seeks) {
            return Err(self.refuse(ErrCode::Busy));
        }
        Ok(gated)
    }

    pub fn gate_challenge(&mut self, cx: &Cx, who: &Who, req: Req) -> Result<Gated, ErrCode> {
        let gated = self.gate_request(cx, who.user, req)?;
        let open = self.challenges_by_user.get(&who.user).copied().unwrap_or(0);
        if open >= self.cfg.challenges_per_user || self.challenges.len() >= self.cfg.max_challenges
        {
            return Err(self.refuse(ErrCode::Busy));
        }
        Ok(gated)
    }

    fn check_accept(&self, cx: &Cx, who: &Who, token: &[u8; 16]) -> Result<&Challenge, ErrCode> {
        let no_such = ErrCode::NoSuchChallenge;
        let challenge = self
            .challenges
            .get(token)
            .filter(|c| c.expires_ms > cx.now_ms)
            .filter(|c| c.creator != who.user && c.to.is_none_or(|to| to == who.user))
            .ok_or(no_such)?;
        if self.live.contains(who.user) || self.live.contains(challenge.creator) {
            return Err(ErrCode::AlreadyPlaying);
        }
        Ok(challenge)
    }

    pub fn gate_accept(&mut self, cx: &Cx, who: &Who, token: &[u8; 16]) -> Result<Peek, ErrCode> {
        self.gate_common(cx, who.user)?;
        match self.check_accept(cx, who, token) {
            Ok(c) => Ok(Peek {
                creator: c.creator,
                creator_hint: c.creator_hint,
                perf: c.tc.perf(),
            }),
            Err(code) => Err(self.refuse(code)),
        }
    }

    // ---- seeks ---------------------------------------------------------------------------

    /// Puts the seek in its pool (a repeated seek of the same pool keeps its place and wait),
    /// answers `seek-ok`, and pairs the pool at once when it reached `wave_at`.
    pub fn add_seek(&mut self, cx: &Cx, who: &Who, gated: Gated, rated: Rated, out: &mut Vec<Out>) {
        self.cancel_rematch_offers(who.user, out);
        let key = (gated.tc, gated.rated);
        let pool = self.pools.entry(key).or_default();
        let id = if let Some(entry) = pool.iter_mut().find(|e| e.user == who.user) {
            entry.rated = rated;
            entry.col = gated.col;
            entry.origin = who.origin;
            entry.name = Arc::clone(&who.name);
            entry.id
        } else {
            let id = self.next_id;
            self.next_id += 1;
            pool.push(SeekEntry {
                user: who.user,
                name: Arc::clone(&who.name),
                rated,
                col: gated.col,
                origin: who.origin,
                joined_ms: cx.now_ms,
                id,
            });
            self.by_user.entry(who.user).or_default().push(key);
            self.seek_total += 1;
            self.stats.seeks_total.fetch_add(1, Relaxed);
            id
        };
        out.push(Out::Frame {
            to: To::Conn(who.conn),
            bytes: frame(|buf| wire::write_seek_ok(buf, id)),
        });
        if self
            .pools
            .get(&key)
            .is_some_and(|p| p.len() >= self.cfg.wave_at)
        {
            self.wave_pool(cx, key, out);
        }
        self.publish();
    }

    /// Removes every seek of `user`; how many there were.
    fn cancel_seeks(&mut self, user: u64) -> usize {
        let Some(keys) = self.by_user.remove(&user) else {
            return 0;
        };
        for key in &keys {
            if let Some(pool) = self.pools.get_mut(key) {
                pool.retain(|e| e.user != user);
                if pool.is_empty() {
                    self.pools.remove(key);
                }
            }
        }
        self.seek_total = self.seek_total.saturating_sub(keys.len());
        keys.len()
    }

    /// `seek-cancel`: leave every pool. Always answered `seek-end`.
    pub fn seek_cancel(&mut self, who: &Who, out: &mut Vec<Out>) {
        self.cancel_seeks(who.user);
        out.push(Out::Frame {
            to: To::Conn(who.conn),
            bytes: frame(|buf| wire::write_seek_end(buf, "cancel")),
        });
        self.publish();
    }

    // ---- challenges ----------------------------------------------------------------------

    /// Stores the challenge under a fresh 128-bit token and tells the creator the token.
    pub fn create_challenge(
        &mut self,
        cx: &Cx,
        who: &Who,
        to: Option<u64>,
        gated: Gated,
        out: &mut Vec<Out>,
    ) {
        self.cancel_rematch_offers(who.user, out);
        let token: [u8; 16] = rand::rng().random();
        let id = self.fresh_id();
        self.challenges.insert(
            token,
            Challenge {
                id,
                creator: who.user,
                creator_name: Arc::clone(&who.name),
                creator_hint: who.hint,
                to: to.filter(|&to| to != who.user),
                tc: gated.tc,
                rated: gated.rated,
                col: gated.col,
                expires_ms: cx.now_ms + self.cfg.challenge_ttl_ms,
            },
        );
        *self.challenges_by_user.entry(who.user).or_default() += 1;
        self.stats.challenges_total.fetch_add(1, Relaxed);
        let exp = cx.unix_ms + self.cfg.challenge_ttl_ms;
        out.push(Out::Frame {
            to: To::Conn(who.conn),
            bytes: frame(|buf| wire::write_challenge_created(buf, id, &hex_encode(&token), exp)),
        });
        self.publish();
    }

    fn drop_challenge(&mut self, token: &[u8; 16]) -> Option<Challenge> {
        let challenge = self.challenges.remove(token)?;
        if let Some(open) = self.challenges_by_user.get_mut(&challenge.creator) {
            *open -= 1;
            if *open == 0 {
                self.challenges_by_user.remove(&challenge.creator);
            }
        }
        Some(challenge)
    }

    /// Accepts once: the challenge is gone whether or not the game could be created.
    pub fn accept(
        &mut self,
        cx: &Cx,
        who: &Who,
        token: &[u8; 16],
        creator: Rated,
        acceptor: Rated,
        out: &mut Vec<Out>,
    ) {
        let challenge = match self.check_accept(cx, who, token) {
            Ok(c) => c.clone(),
            Err(code) => {
                self.refuse(code);
                out.push(Self::refusal(who, code));
                return;
            }
        };
        self.drop_challenge(token);
        let creator_party = Party {
            user: challenge.creator,
            name: challenge.creator_name,
            rating: creator.rating,
        };
        let acceptor_party = Party {
            user: who.user,
            name: Arc::clone(&who.name),
            rating: acceptor.rating,
        };
        let creator_white = match challenge.col {
            ColorPref::White => true,
            ColorPref::Black => false,
            ColorPref::Random => rand::rng().random(),
        };
        let (white, black) = if creator_white {
            (creator_party, acceptor_party)
        } else {
            (acceptor_party, creator_party)
        };
        if self.make_game(
            cx,
            challenge.tc,
            challenge.rated,
            white,
            black,
            challenge.id,
            FLAG_CHALLENGE,
            out,
        ) {
            self.stats.challenge_games_total.fetch_add(1, Relaxed);
        } else {
            out.push(Self::refusal(who, ErrCode::Busy));
        }
        self.publish();
    }

    // ---- games ---------------------------------------------------------------------------

    /// Registers the two users as playing, cancels their seeks and emits the game. `flags` are
    /// the origin bits of [`CreateRec::flags`]: `0` for a pool pairing, [`FLAG_CHALLENGE`] or
    /// [`arena_core::codec::FLAG_REMATCH`]; the archive keeps them and the season ladder
    /// excludes such games. False when a game could not be made (no id, or one of them is
    /// already playing).
    #[allow(clippy::too_many_arguments)]
    fn make_game(
        &mut self,
        cx: &Cx,
        tc: TimeControl,
        rated: bool,
        white: Party,
        black: Party,
        source_id: u64,
        flags: u8,
        out: &mut Vec<Out>,
    ) -> bool {
        let id = self
            .ids
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .next(cx.unix_ms / 1000);
        let Ok(id) = id else {
            tracing::error!("the game id generator refused an id; no game is created");
            self.stats.create_failed_total.fetch_add(1, Relaxed);
            return false;
        };
        if !self.live.try_begin(id.get(), white.user, black.user) {
            return false;
        }
        self.cancel_seeks(white.user);
        self.cancel_seeks(black.user);
        self.cancel_rematch_offers(white.user, out);
        self.cancel_rematch_offers(black.user, out);
        for (me, opponent, color) in [
            (white.user, black.user, pairing::Color::White),
            (black.user, white.user, pairing::Color::Black),
        ] {
            self.last.insert(
                me,
                Last {
                    opponent,
                    color,
                    at_ms: cx.now_ms,
                },
            );
        }
        self.stats.games_total.fetch_add(1, Relaxed);
        out.push(Out::Create(Box::new(NewGame {
            header: CreateRec {
                game_id: id.get(),
                white: white.user,
                black: black.user,
                initial_cs: tc.initial_cs(),
                increment_cs: tc.increment_cs(),
                rated,
                perf: tc.perf().code(),
                start_ms: cx.unix_ms,
                flags,
                source_id,
            },
            white,
            black,
        })));
        true
    }

    // ---- waves ---------------------------------------------------------------------------

    /// One pairing wave over every pool, then the sweeps of expired seeks and challenges.
    pub fn wave(&mut self, cx: &Cx, out: &mut Vec<Out>) {
        let keys: Vec<PoolKey> = self.pools.keys().copied().collect();
        for key in keys {
            self.wave_pool(cx, key, out);
        }
        self.sweep(cx, out);
        self.publish();
    }

    fn wave_pool(&mut self, cx: &Cx, key: PoolKey, out: &mut Vec<Out>) {
        if cx.shedding {
            return;
        }
        let Some(pool) = self.pools.get(&key) else {
            return;
        };
        let rated = key.1;
        let same_network = self.stats.same_network_rated.load(Relaxed);
        let seeks: Vec<Seek> = pool
            .iter()
            .map(|e| {
                let last = self.last.get(&e.user);
                Seek {
                    user: e.user,
                    rating: e.rated.rating,
                    provisional: e.rated.provisional,
                    waited_cs: cx.now_ms.saturating_sub(e.joined_ms) / 10,
                    // Rated pools take no colour wish (D-61): the coin below decides.
                    color_pref: if rated { ColorPref::Random } else { e.col },
                    last_color: last.filter(|_| !rated).map(|l| l.color),
                    // Only rated pairs are checked (`pairing::pair`); 0 is unknown (D-60).
                    ip_hash: if same_network { e.origin.addr } else { 0 },
                    device_hash: e.origin.device,
                    last_opponent: last.map(|l| l.opponent),
                    rated,
                }
            })
            .collect();
        let mut skipped = pairing::Skipped::default();
        let pairs = pairing::pair_counting(&seeks, &mut skipped);
        self.stats
            .skipped_network_total
            .fetch_add(skipped.network, Relaxed);
        self.stats
            .skipped_device_total
            .fetch_add(skipped.device, Relaxed);
        for (white, black) in pairs {
            let (white, black) = if rated && self.coin.random::<bool>() {
                (black, white)
            } else {
                (white, black)
            };
            let entry = |user: u64| {
                self.pools
                    .get(&key)
                    .and_then(|p| p.iter().find(|e| e.user == user))
                    .cloned()
            };
            let (Some(w), Some(b)) = (entry(white), entry(black)) else {
                continue;
            };
            let party = |e: &SeekEntry| Party {
                user: e.user,
                name: Arc::clone(&e.name),
                rating: e.rated.rating,
            };
            self.stats.pairs_total.fetch_add(1, Relaxed);
            if !self.make_game(cx, key.0, key.1, party(&w), party(&b), w.id, 0, out) {
                // Someone is playing already (a recovered game): their seeks are stale.
                for user in [white, black] {
                    if self.live.contains(user) {
                        self.cancel_seeks(user);
                    }
                }
            }
        }
    }

    /// Expired seeks (told `seek-end`), challenges, and the bounded side tables.
    fn sweep(&mut self, cx: &Cx, out: &mut Vec<Out>) {
        let ttl = self.cfg.seek_ttl_ms;
        let expired: Vec<(u64, PoolKey)> = self
            .pools
            .iter()
            .flat_map(|(key, pool)| {
                pool.iter()
                    .filter(|e| cx.now_ms.saturating_sub(e.joined_ms) >= ttl)
                    .map(|e| (e.user, *key))
            })
            .collect();
        let mut told: Vec<u64> = Vec::new();
        for (user, key) in expired {
            if let Some(pool) = self.pools.get_mut(&key) {
                pool.retain(|e| e.user != user);
                if pool.is_empty() {
                    self.pools.remove(&key);
                }
            }
            if let Some(keys) = self.by_user.get_mut(&user) {
                keys.retain(|k| *k != key);
                if keys.is_empty() {
                    self.by_user.remove(&user);
                }
            }
            self.seek_total = self.seek_total.saturating_sub(1);
            self.stats.seeks_expired_total.fetch_add(1, Relaxed);
            if !told.contains(&user) {
                told.push(user);
                out.push(Out::Frame {
                    to: To::User(user),
                    bytes: frame(|buf| wire::write_seek_end(buf, "expired")),
                });
            }
        }
        self.sweep_rematches(cx, out);
        let dead: Vec<[u8; 16]> = self
            .challenges
            .iter()
            .filter(|(_, c)| c.expires_ms <= cx.now_ms)
            .map(|(token, _)| *token)
            .collect();
        for token in dead {
            self.drop_challenge(&token);
        }
        self.rates.retain(|_, log| {
            log.back()
                .is_some_and(|&at| cx.now_ms.saturating_sub(at) < RATE_WINDOW_MS)
        });
        self.ratings
            .retain(|_, (_, at)| cx.now_ms.saturating_sub(*at) < RATING_TTL_MS);
        self.last
            .retain(|_, l| cx.now_ms.saturating_sub(l.at_ms) < LAST_GAME_TTL_MS);
        if self.last.len() > LAST_GAME_CAP {
            self.last.clear();
        }
    }

    /// A game the lobby asked for was refused by its shard (or never reached it): tell both.
    pub fn refused(users: [u64; 2], out: &mut Vec<Out>) {
        for user in users {
            out.push(Out::Frame {
                to: To::User(user),
                bytes: err_frame(ErrCode::Busy),
            });
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const SEC: u64 = 1_000;

    fn fixture(tweak: impl FnOnce(&mut LobbySection)) -> (Lobby, Arc<LiveSet>) {
        let mut cfg = LobbySection::default();
        tweak(&mut cfg);
        let live = Arc::new(LiveSet::default());
        let ids = Arc::new(Mutex::new(GameIdGen::new(7)));
        let lobby = Lobby::new(cfg, Arc::clone(&live), ids, Arc::new(LobbyStats::default()));
        (lobby, live)
    }

    fn cx(now_ms: u64) -> Cx {
        Cx {
            now_ms,
            unix_ms: 1_800_000_000_000 + now_ms,
            shedding: false,
        }
    }

    fn who(user: u64) -> Who {
        Who {
            conn: ConnRef {
                idx: user as u32,
                generation: 1,
            },
            user,
            name: format!("u{user}").into(),
            hint: 1500,
            origin: Origin::default(),
        }
    }

    fn req(t: u32, i: u32, rated: bool) -> Req {
        Req {
            t,
            i,
            rated,
            col: ColorPref::Random,
        }
    }

    fn rated(rating: i16) -> Rated {
        Rated {
            rating,
            provisional: false,
        }
    }

    fn seek(l: &mut Lobby, now: u64, user: u64, rating: i16, r: Req) -> Vec<Out> {
        seek_as(l, now, &who(user), rating, r)
    }

    fn seek_as(l: &mut Lobby, now: u64, w: &Who, rating: i16, r: Req) -> Vec<Out> {
        let mut out = Vec::new();
        let g = l.gate_seek(&cx(now), w, r).expect("gate");
        l.add_seek(&cx(now), w, g, rated(rating), &mut out);
        out
    }

    fn games(out: &[Out]) -> Vec<&NewGame> {
        out.iter()
            .filter_map(|o| match o {
                Out::Create(g) => Some(&**g),
                Out::Frame { .. } => None,
            })
            .collect()
    }

    fn frames_to(out: &[Out], to: To) -> Vec<serde_json::Value> {
        out.iter()
            .filter_map(|o| match o {
                Out::Frame { to: t, bytes } if *t == to => serde_json::from_slice(bytes).ok(),
                _ => None,
            })
            .collect()
    }

    fn only_frame(out: &[Out], user: u64) -> serde_json::Value {
        let mut found = frames_to(out, To::Conn(who(user).conn));
        assert_eq!(found.len(), 1, "{out:?}");
        found.remove(0)
    }

    fn wave(l: &mut Lobby, now: u64) -> Vec<Out> {
        let mut out = Vec::new();
        l.wave(&cx(now), &mut out);
        out
    }

    #[test]
    fn a_wave_pairs_close_ratings_and_a_seek_ok_comes_first() {
        let (mut l, live) = fixture(|_| {});
        let first = seek(&mut l, 0, 1, 1500, req(300, 0, true));
        assert_eq!(only_frame(&first, 1)["t"], "seek-ok");
        seek(&mut l, 0, 2, 1520, req(300, 0, true));
        seek(&mut l, 0, 3, 1900, req(300, 0, true));
        assert_eq!(l.seek_count(), 3);
        let out = wave(&mut l, 2 * SEC);
        let made = games(&out);
        assert_eq!(made.len(), 1, "3 and 1900 are out of the +-50 window");
        let g = made[0];
        assert_eq!(
            {
                let mut u = [g.header.white, g.header.black];
                u.sort_unstable();
                u
            },
            [1, 2]
        );
        assert_eq!(g.header.initial_cs, 30_000);
        assert!(g.header.rated);
        assert_eq!(g.header.perf, Perf::Blitz.code());
        assert_eq!(g.header.start_ms, 1_800_000_000_000 + 2 * SEC);
        assert_eq!(g.header.flags, 0, "a pool pairing has no origin bit");
        assert_eq!(l.seek_count(), 1, "the paired users' seeks are gone");
        assert!(live.contains(1) && live.contains(2) && !live.contains(3));
    }

    #[test]
    fn windows_widen_with_the_wait() {
        let (mut l, _) = fixture(|_| {});
        seek(&mut l, 0, 1, 1500, req(300, 0, false));
        seek(&mut l, 0, 2, 1900, req(300, 0, false));
        assert!(games(&wave(&mut l, 2 * SEC)).is_empty());
        assert!(games(&wave(&mut l, 20 * SEC)).is_empty(), "window is 350");
        assert_eq!(
            games(&wave(&mut l, 30 * SEC)).len(),
            1,
            "window is 500 at 30 s"
        );
    }

    #[test]
    fn a_pool_that_reaches_twenty_pairs_at_once() {
        let (mut l, _) = fixture(|c| c.max_seeks = 100);
        let mut all = Vec::new();
        for user in 1..=20 {
            all.extend(seek(&mut l, 0, user, 1500, req(180, 0, false)));
        }
        assert_eq!(games(&all).len(), 10, "no wave tick was needed");
        assert_eq!(l.seek_count(), 0);
    }

    #[test]
    fn pools_are_per_time_control_and_rated_flag() {
        let (mut l, _) = fixture(|_| {});
        seek(&mut l, 0, 1, 1500, req(300, 0, true));
        seek(&mut l, 0, 2, 1500, req(300, 0, false));
        seek(&mut l, 0, 3, 1500, req(300, 2, true));
        seek(&mut l, 0, 4, 1500, req(180, 0, true));
        assert!(games(&wave(&mut l, 2 * SEC)).is_empty());
        seek(&mut l, 3 * SEC, 5, 1500, req(300, 0, true));
        assert_eq!(games(&wave(&mut l, 4 * SEC)).len(), 1);
    }

    #[test]
    fn rated_pools_never_pair_one_network_or_one_device() {
        let net = |addr| Origin { addr, device: 0 };
        let dev = |device| Origin { addr: 0, device };
        // (rated, lobby.same_network_rated, origins, paired)
        let cases = [
            (true, true, [net(7), net(7)], false),
            (true, true, [net(7), net(8)], true),
            (true, true, [net(0), net(0)], true),
            (false, true, [net(7), net(7)], true),
            (true, false, [net(7), net(7)], true),
            (true, false, [dev(5), dev(5)], false),
            (true, true, [dev(5), dev(6)], true),
            (false, true, [dev(5), dev(5)], true),
        ];
        for (case, (is_rated, rule, origins, paired)) in cases.into_iter().enumerate() {
            let (mut l, _) = fixture(|c| c.same_network_rated = rule);
            for (user, origin) in [1, 2].into_iter().zip(origins) {
                let mut w = who(user);
                w.origin = origin;
                seek_as(&mut l, 0, &w, 1500, req(300, 0, is_rated));
            }
            let made = games(&wave(&mut l, 2 * SEC)).len();
            assert_eq!(made, usize::from(paired), "case {case}");
        }
        // A repeated seek carries the socket's latest origin.
        let (mut l, _) = fixture(|_| {});
        let mut w = who(1);
        w.origin = net(7);
        seek_as(&mut l, 0, &w, 1500, req(300, 0, true));
        w.origin = net(9);
        seek_as(&mut l, 0, &w, 1500, req(300, 0, true));
        let mut other = who(2);
        other.origin = net(7);
        seek_as(&mut l, 0, &other, 1500, req(300, 0, true));
        assert_eq!(games(&wave(&mut l, 2 * SEC)).len(), 1);
    }

    #[test]
    fn refused_pairs_are_counted_and_the_rule_switches_at_the_next_wave() {
        let (mut l, live) = fixture(|_| {});
        let stats = Arc::clone(&l.stats);
        let count = || {
            (
                stats.skipped_network_total.load(Relaxed),
                stats.skipped_device_total.load(Relaxed),
            )
        };
        for user in [1, 2] {
            let mut w = who(user);
            w.origin = Origin { addr: 7, device: 3 };
            seek_as(&mut l, 0, &w, 1500, req(300, 0, true));
        }
        assert!(games(&wave(&mut l, 2 * SEC)).is_empty());
        assert_eq!(count(), (2, 0), "one address: counted as network");
        // A reload turns the address rule off; the device rule still holds.
        stats.same_network_rated.store(false, Relaxed);
        assert!(games(&wave(&mut l, 4 * SEC)).is_empty());
        assert_eq!(count(), (2, 2));
        let mut w = who(3);
        w.origin = Origin { addr: 7, device: 4 };
        seek_as(&mut l, 4 * SEC, &w, 1500, req(300, 0, true));
        assert_eq!(
            games(&wave(&mut l, 6 * SEC)).len(),
            1,
            "same address, other device"
        );
        assert!(live.contains(3));
        let mut gauge = None;
        stats.visit(|name, _, value| {
            if name == "arena_lobby_same_network_rated" {
                gauge = Some(value);
            }
        });
        assert_eq!(gauge, Some(0));
    }

    #[test]
    fn rated_pools_ignore_colour_wishes_and_toss_a_coin() {
        let mut white_count = [0u32; 2];
        for seed in 0..64 {
            let (mut l, _) = fixture(|_| {});
            l.seed_coin(seed);
            let mut r = req(300, 0, true);
            r.col = ColorPref::White;
            seek(&mut l, 0, 1, 1500, r);
            seek(&mut l, 0, 2, 1500, r);
            let out = wave(&mut l, 2 * SEC);
            let made = games(&out);
            assert_eq!(made.len(), 1, "two white wishes pair in a rated pool");
            white_count[usize::from(made[0].header.white == 2)] += 1;
        }
        // Each user had white at least once: a fixed assignment never does.
        assert!(white_count.iter().all(|&n| n > 0), "{white_count:?}");
        // The coin is seedable: the same seed gives the same colours.
        let colours = |seed| {
            let (mut l, _) = fixture(|_| {});
            l.seed_coin(seed);
            (0..16)
                .map(|round| {
                    let (a, b) = (10 + 2 * round, 11 + 2 * round);
                    seek(&mut l, 0, a, 1500, req(300, 0, true));
                    seek(&mut l, 0, b, 1500, req(300, 0, true));
                    games(&wave(&mut l, 2 * SEC))[0].header.white == a
                })
                .collect::<Vec<_>>()
        };
        assert_eq!(colours(7), colours(7));
        assert_ne!(colours(7), colours(8));
        // A casual pool keeps the wishes: white against black, and two white wishes never pair.
        for _ in 0..16 {
            let (mut l, _) = fixture(|_| {});
            let mut r = req(300, 0, false);
            r.col = ColorPref::Black;
            seek(&mut l, 0, 1, 1500, r);
            r.col = ColorPref::White;
            seek(&mut l, 0, 2, 1500, r);
            let out = wave(&mut l, 2 * SEC);
            assert_eq!(games(&out)[0].header.white, 2);
        }
        let (mut l, _) = fixture(|_| {});
        let mut r = req(300, 0, false);
        r.col = ColorPref::White;
        seek(&mut l, 0, 1, 1500, r);
        seek(&mut l, 0, 2, 1500, r);
        assert!(games(&wave(&mut l, 2 * SEC)).is_empty());
    }

    #[test]
    fn a_new_game_cancels_the_users_other_seeks() {
        let (mut l, live) = fixture(|_| {});
        seek(&mut l, 0, 1, 1500, req(300, 0, false));
        seek(&mut l, 0, 1, 1500, req(60, 0, false));
        assert_eq!(l.seek_count(), 2);
        seek(&mut l, 0, 2, 1500, req(300, 0, false));
        let out = wave(&mut l, 2 * SEC);
        assert_eq!(games(&out).len(), 1);
        assert_eq!(l.seek_count(), 0, "user 1's 60 s seek went with the game");
        assert!(live.contains(1));
        // While playing, new seeks are refused.
        let mut dummy = Vec::new();
        assert_eq!(
            l.gate_seek(&cx(3 * SEC), &who(1), req(60, 0, false)).err(),
            Some(ErrCode::AlreadyPlaying)
        );
        l.seek_cancel(&who(1), &mut dummy);
    }

    #[test]
    fn one_seek_per_pool_and_a_cap_of_pools_per_user() {
        let (mut l, _) = fixture(|c| c.seeks_per_user = 2);
        seek(&mut l, 0, 1, 1500, req(300, 0, false));
        // Again in the same pool: same seek, same id, still one.
        let again = seek(&mut l, SEC, 1, 1500, req(300, 0, false));
        assert_eq!(only_frame(&again, 1)["t"], "seek-ok");
        assert_eq!(l.seek_count(), 1);
        seek(&mut l, 0, 1, 1500, req(60, 0, false));
        assert_eq!(
            l.gate_seek(&cx(2 * SEC), &who(1), req(600, 0, false)).err(),
            Some(ErrCode::Busy),
            "a third pool"
        );
        assert!(
            l.gate_seek(&cx(2 * SEC), &who(1), req(60, 0, false))
                .is_ok()
        );
    }

    #[test]
    fn the_total_of_seeks_is_capped() {
        let (mut l, _) = fixture(|c| {
            c.max_seeks = 2;
            c.seeks_per_user = 2;
        });
        seek(&mut l, 0, 1, 1500, req(300, 0, false));
        seek(&mut l, 0, 2, 1500, req(300, 0, false));
        assert_eq!(
            l.gate_seek(&cx(0), &who(3), req(300, 0, false)).err(),
            Some(ErrCode::Busy)
        );
    }

    #[test]
    fn seek_cancel_leaves_every_pool_and_expiry_tells_the_user() {
        let (mut l, _) = fixture(|c| c.seek_ttl_ms = 10_000);
        seek(&mut l, 0, 1, 1500, req(300, 0, false));
        seek(&mut l, 0, 1, 1500, req(60, 0, false));
        let mut out = Vec::new();
        l.seek_cancel(&who(1), &mut out);
        assert_eq!(only_frame(&out, 1)["d"]["why"], "cancel");
        assert_eq!(l.seek_count(), 0);

        seek(&mut l, 0, 2, 1500, req(300, 0, false));
        seek(&mut l, 6 * SEC, 2, 1500, req(60, 0, false));
        let out = wave(&mut l, 11 * SEC);
        assert_eq!(l.seek_count(), 1, "only the old seek expired");
        let told = frames_to(&out, To::User(2));
        assert_eq!(told.len(), 1);
        assert_eq!(told[0]["d"]["why"], "expired");
        let out = wave(&mut l, 17 * SEC);
        assert_eq!(l.seek_count(), 0);
        assert_eq!(frames_to(&out, To::User(2)).len(), 1);
    }

    #[test]
    fn the_last_opponent_is_avoided_until_one_has_waited_a_minute() {
        let (mut l, live) = fixture(|c| c.seek_ttl_ms = 600_000);
        seek(&mut l, 0, 1, 1500, req(300, 0, false));
        seek(&mut l, 0, 2, 1500, req(300, 0, false));
        assert_eq!(games(&wave(&mut l, 2 * SEC)).len(), 1);
        let ended = |live: &LiveSet| {
            let game = live.game_of(1).unwrap();
            live.end(game);
        };
        ended(&live);
        seek(&mut l, 10 * SEC, 1, 1500, req(300, 0, false));
        seek(&mut l, 10 * SEC, 2, 1500, req(300, 0, false));
        assert!(games(&wave(&mut l, 12 * SEC)).is_empty(), "no rematch yet");
        assert_eq!(games(&wave(&mut l, 71 * SEC)).len(), 1, "after a 60 s wait");
    }

    #[test]
    fn shedding_refuses_requests_and_holds_the_pools() {
        let (mut l, _) = fixture(|_| {});
        let shed = Cx {
            shedding: true,
            ..cx(0)
        };
        assert_eq!(
            l.gate_seek(&shed, &who(1), req(300, 0, false)).err(),
            Some(ErrCode::Busy)
        );
        assert_eq!(
            l.gate_challenge(&shed, &who(1), req(300, 0, false)).err(),
            Some(ErrCode::Busy)
        );
        seek(&mut l, 0, 1, 1500, req(300, 0, false));
        seek(&mut l, 0, 2, 1500, req(300, 0, false));
        let mut out = Vec::new();
        l.wave(
            &Cx {
                shedding: true,
                ..cx(2 * SEC)
            },
            &mut out,
        );
        assert!(games(&out).is_empty(), "no game is created while shedding");
        assert_eq!(l.seek_count(), 2);
        assert_eq!(
            games(&wave(&mut l, 4 * SEC)).len(),
            1,
            "paired once it clears"
        );
    }

    #[test]
    fn bad_time_controls_and_the_rate_limit() {
        let (mut l, _) = fixture(|c| c.rate_per_min = 3);
        for (t, i) in [(14, 0), (10_801, 0), (60, 181), (0, 0)] {
            let mut l2 = fixture(|_| {}).0;
            assert_eq!(
                l2.gate_seek(&cx(0), &who(1), req(t, i, false)).err(),
                Some(ErrCode::BadTimeControl),
                "{t}+{i}"
            );
        }
        for n in 0..3 {
            assert!(l.gate_seek(&cx(n), &who(1), req(300, 0, false)).is_ok());
        }
        assert_eq!(
            l.gate_seek(&cx(10), &who(1), req(300, 0, false)).err(),
            Some(ErrCode::RateLimited)
        );
        assert!(
            l.gate_seek(&cx(10), &who(2), req(300, 0, false)).is_ok(),
            "the limit is per user"
        );
        assert_eq!(
            l.gate_challenge(&cx(59 * SEC), &who(1), req(300, 0, false))
                .err(),
            Some(ErrCode::RateLimited),
            "challenges and seeks share the budget"
        );
        assert!(
            l.gate_seek(&cx(60 * SEC), &who(1), req(300, 0, false))
                .is_ok(),
            "a minute later the first request is out of the window"
        );
    }

    #[test]
    fn a_challenge_is_accepted_once_by_someone_else() {
        let (mut l, live) = fixture(|_| {});
        let alice = who(1);
        let mut out = Vec::new();
        let g = l.gate_challenge(&cx(0), &alice, req(180, 2, true)).unwrap();
        l.create_challenge(&cx(0), &alice, None, g, &mut out);
        let created = only_frame(&out, 1);
        assert_eq!(created["t"], "challenge-created");
        let token_hex = created["d"]["token"].as_str().unwrap();
        assert_eq!(token_hex.len(), 32);
        assert_eq!(
            created["d"]["exp"],
            1_800_000_000_000u64 + 30 * 60_000,
            "30 min lifetime"
        );
        let token = wire::parse_token(token_hex).unwrap();

        // The creator cannot accept their own link; a stranger can.
        assert_eq!(
            l.gate_accept(&cx(SEC), &alice, &token).err(),
            Some(ErrCode::NoSuchChallenge)
        );
        let bob = who(2);
        let peek = l.gate_accept(&cx(SEC), &bob, &token).unwrap();
        assert_eq!(peek.creator, 1);
        assert_eq!(peek.perf, Perf::Blitz);
        let mut out = Vec::new();
        l.accept(&cx(SEC), &bob, &token, rated(1600), rated(1400), &mut out);
        let made = games(&out);
        assert_eq!(made.len(), 1);
        assert!(made[0].header.rated);
        assert_eq!(made[0].header.increment_cs, 200);
        assert_ne!(made[0].header.source_id, 0);
        assert_eq!(made[0].header.flags, FLAG_CHALLENGE);
        let (w, b) = (&made[0].white, &made[0].black);
        assert_eq!(
            [(w.user, w.rating), (b.user, b.rating)]
                .into_iter()
                .collect::<std::collections::HashMap<_, _>>(),
            [(1, 1600), (2, 1400)].into_iter().collect()
        );
        assert!(live.contains(1) && live.contains(2));
        assert_eq!(l.challenge_count(), 0);

        // The token is spent.
        live.end(live.game_of(1).unwrap());
        assert_eq!(
            l.gate_accept(&cx(2 * SEC), &who(3), &token).err(),
            Some(ErrCode::NoSuchChallenge)
        );
    }

    #[test]
    fn a_challenge_for_one_user_and_a_colour_choice() {
        let (mut l, _) = fixture(|_| {});
        let alice = who(1);
        let mut out = Vec::new();
        let mut r = req(300, 0, false);
        r.col = ColorPref::Black;
        let g = l.gate_challenge(&cx(0), &alice, r).unwrap();
        l.create_challenge(&cx(0), &alice, Some(2), g, &mut out);
        let token = wire::parse_token(only_frame(&out, 1)["d"]["token"].as_str().unwrap()).unwrap();
        assert_eq!(
            l.gate_accept(&cx(1), &who(3), &token).err(),
            Some(ErrCode::NoSuchChallenge),
            "not for user 3"
        );
        let bob = who(2);
        l.gate_accept(&cx(1), &bob, &token).unwrap();
        let mut out = Vec::new();
        l.accept(&cx(1), &bob, &token, rated(1500), rated(1500), &mut out);
        assert_eq!(
            games(&out)[0].header.black,
            1,
            "the creator asked for black"
        );
    }

    #[test]
    fn challenges_expire_on_the_wave_tick_and_not_before_their_time() {
        let (mut l, _) = fixture(|c| c.challenge_ttl_ms = 5_000);
        let alice = who(1);
        let mut out = Vec::new();
        let g = l
            .gate_challenge(&cx(0), &alice, req(300, 0, false))
            .unwrap();
        l.create_challenge(&cx(0), &alice, None, g, &mut out);
        let token = wire::parse_token(only_frame(&out, 1)["d"]["token"].as_str().unwrap()).unwrap();
        assert!(l.gate_accept(&cx(4_999), &who(2), &token).is_ok());
        // Past the lifetime the token is dead even before the sweep ran.
        assert_eq!(
            l.gate_accept(&cx(5_000), &who(2), &token).err(),
            Some(ErrCode::NoSuchChallenge)
        );
        assert_eq!(l.challenge_count(), 1);
        wave(&mut l, 5_000);
        assert_eq!(l.challenge_count(), 0, "the sweep dropped it");
        assert!(l.challenges_by_user.is_empty());
    }

    #[test]
    fn a_player_in_a_game_can_neither_challenge_nor_accept_and_caps_hold() {
        let (mut l, live) = fixture(|c| {
            c.challenges_per_user = 1;
            c.max_challenges = 3;
        });
        let alice = who(1);
        let mut out = Vec::new();
        let g = l
            .gate_challenge(&cx(0), &alice, req(300, 0, false))
            .unwrap();
        l.create_challenge(&cx(0), &alice, None, g, &mut out);
        let token = wire::parse_token(only_frame(&out, 1)["d"]["token"].as_str().unwrap()).unwrap();
        assert_eq!(
            l.gate_challenge(&cx(1), &alice, req(300, 0, false)).err(),
            Some(ErrCode::Busy),
            "one open challenge per user"
        );
        // The creator starts another game; accepting the old link is refused for the acceptor.
        assert!(live.try_begin(99, 1, 50));
        assert_eq!(
            l.gate_accept(&cx(2), &who(2), &token).err(),
            Some(ErrCode::AlreadyPlaying)
        );
        assert_eq!(
            l.gate_challenge(&cx(3), &who(1), req(300, 0, false)).err(),
            Some(ErrCode::AlreadyPlaying)
        );
        assert!(live.try_begin(98, 2, 51));
        assert_eq!(
            l.gate_accept(&cx(4), &who(2), &token).err(),
            Some(ErrCode::AlreadyPlaying)
        );
        // Total cap.
        let mut out = Vec::new();
        for user in [10, 11] {
            let w = who(user);
            let g = l.gate_challenge(&cx(5), &w, req(300, 0, false)).unwrap();
            l.create_challenge(&cx(5), &w, None, g, &mut out);
        }
        assert_eq!(
            l.gate_challenge(&cx(6), &who(12), req(300, 0, false)).err(),
            Some(ErrCode::Busy),
            "3 open challenges, cap is 3"
        );
    }

    #[test]
    fn the_rating_cache_expires_and_seeds_nothing_by_itself() {
        let (mut l, _) = fixture(|_| {});
        assert_eq!(l.cached_rating(1, Perf::Blitz, 0), None);
        l.cache_rating(1, Perf::Blitz, rated(1700), 1_000);
        assert_eq!(l.cached_rating(1, Perf::Blitz, 5_000), Some(rated(1700)));
        assert_eq!(l.cached_rating(1, Perf::Rapid, 5_000), None);
        assert_eq!(
            l.cached_rating(1, Perf::Blitz, 11_000),
            None,
            "10 s lifetime"
        );
    }

    #[test]
    fn a_refused_creation_tells_both_players() {
        let mut out = Vec::new();
        Lobby::refused([1, 2], &mut out);
        assert_eq!(frames_to(&out, To::User(1))[0]["d"]["c"], "busy");
        assert_eq!(frames_to(&out, To::User(2))[0]["d"]["c"], "busy");
    }
}
