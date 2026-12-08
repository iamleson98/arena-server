//! One live game per user, across crashes (`docs/ARCHITECTURE.md` §13 risk 6, D-59).
//!
//! The world here is what the shard runners, the journal driver and the lobby task do around
//! several shard cores, with a writer whose passes the test controls: every shard appends to its
//! own buffer, a pass takes the buffers in shard order up to `max_batch_records` and commits them
//! in one transaction (or, in isolate mode, record by record), and only then publishes each
//! shard's committed mark, which releases the gated notices. Notices go through the real
//! `notice_handler` into the real `LiveSet` and `Lobby`; the lobby's games become
//! `Input::CreateGame` on the shard `shard_of` names.
//!
//! The durable journal is what a `kill -9` leaves: the property is checked after every
//! transaction (so it holds for a crash at any instant), and a restart rebuilds every live game
//! from it as start-up does (`LiveSet::begin_recovered`, then `Input::Recover`).

use std::collections::{BTreeMap, HashMap, VecDeque};
use std::sync::{Arc, Mutex};

use arena_core::clock::ClockConfig;
use arena_core::codec::{CreateRec, JournalRec, SnapshotRec, Status as CStatus};
use arena_core::ids::{GameId, GameIdGen};
use arena_core::pairing::ColorPref;
use arena_server::config::LobbySection;
use arena_server::lobby::{
    Cx, LiveSet, Lobby, LobbyMsg, LobbyStats, Origin, Out, Rated, Req, Who, notice_handler,
};
use arena_server::registry::NoticeHandler;
use arena_server::shard::{
    ConnRef, CreateGame, Input, Notice, PlayerInit, RecoverIn, ShardConfig, ShardCore, shard_of,
};
use arena_server::wire::ErrCode;

const UNIX_BASE_MS: u64 = 1_800_000_000_000;
/// The first-move window of a 3+0 game: a game nobody moves in ends (aborted) after it.
const FIRST_MOVE_MS: u64 = 30_000;

struct Shard {
    core: ShardCore,
    /// Records appended and not taken by the writer yet.
    buf: VecDeque<JournalRec>,
    /// Records of this shard committed so far (the mark the writer publishes).
    committed: u64,
    /// Gated notices and their marks, waiting for the commit.
    held: Vec<(u64, Notice)>,
}

impl Shard {
    fn new() -> Self {
        Self {
            core: ShardCore::new(ShardConfig::default()),
            buf: VecDeque::new(),
            committed: 0,
            held: Vec::new(),
        }
    }
}

/// How a writer pass ends.
#[derive(Clone, Copy, Debug)]
enum Pass {
    /// One transaction; the marks are published.
    Commit,
    /// Isolate mode: one transaction per record, and the process dies after `n` of them.
    CrashAfter(usize),
    /// One transaction without the records `quarantine` names (D-31); the marks are published.
    Quarantine(fn(&JournalRec) -> bool),
}

type Inbox = tokio::sync::mpsc::Receiver<LobbyMsg>;

struct World {
    seed: u64,
    shards: Vec<Shard>,
    /// The journal tables: committed records in commit order. A crash keeps exactly these.
    durable: Vec<JournalRec>,
    live: Arc<LiveSet>,
    lobby: Lobby,
    ids: Arc<Mutex<GameIdGen>>,
    id_key: u32,
    handler: NoticeHandler,
    rx: Inbox,
    now_ms: u64,
    /// When each game's players were freed (`now_ms`), for the latency check.
    freed: Vec<u64>,
}

/// The lobby, its index and the notice path, as a process start makes them.
fn process(ids: &Arc<Mutex<GameIdGen>>) -> (Arc<LiveSet>, Lobby, NoticeHandler, Inbox) {
    let live = Arc::new(LiveSet::default());
    let stats = Arc::new(LobbyStats::default());
    let (tx, rx) = tokio::sync::mpsc::channel(1024);
    let handler = notice_handler(
        Arc::clone(&live),
        tx,
        Arc::clone(&stats),
        Arc::new(|_| {}) as NoticeHandler,
    );
    let lobby = Lobby::new(
        LobbySection::default(),
        Arc::clone(&live),
        Arc::clone(ids),
        stats,
    );
    (live, lobby, handler, rx)
}

impl World {
    fn new(seed: u64, shards: usize, id_key: u32) -> Self {
        let ids = Arc::new(Mutex::new(GameIdGen::new(id_key)));
        let (live, lobby, handler, rx) = process(&ids);
        Self {
            seed,
            shards: (0..shards).map(|_| Shard::new()).collect(),
            durable: Vec::new(),
            live,
            lobby,
            ids,
            id_key,
            handler,
            rx,
            now_ms: 0,
            freed: Vec::new(),
        }
    }

    fn cx(&self) -> Cx {
        Cx {
            now_ms: self.now_ms,
            unix_ms: UNIX_BASE_MS + self.now_ms,
            shedding: false,
        }
    }

    fn who(user: u64) -> Who {
        Who {
            conn: ConnRef {
                idx: u32::try_from(user).unwrap(),
                generation: 1,
            },
            user,
            name: format!("u{user}").into(),
            hint: 1500,
            origin: Origin::default(),
        }
    }

    fn step(&mut self, shard: usize, input: Input) {
        let fx = self.shards[shard].core.step(self.now_ms / 10, input);
        self.shards[shard].buf.extend(fx.journal.iter().cloned());
        for notice in &fx.notices {
            (self.handler)(notice.clone());
        }
        for gated in &fx.gated_notices {
            self.shards[shard]
                .held
                .push((gated.mark, gated.notice.clone()));
        }
        self.release(shard);
    }

    /// The runner passes on every gated notice whose record is committed.
    fn release(&mut self, shard: usize) {
        let committed = self.shards[shard].committed;
        let (due, later): (Vec<_>, Vec<_>) = std::mem::take(&mut self.shards[shard].held)
            .into_iter()
            .partition(|(mark, _)| *mark <= committed);
        self.shards[shard].held = later;
        for (_, notice) in due {
            (self.handler)(notice);
        }
        self.lobby_inbox();
    }

    fn lobby_inbox(&mut self) {
        while let Ok(msg) = self.rx.try_recv() {
            match msg {
                LobbyMsg::GameEnded(done) => {
                    self.freed.push(self.now_ms);
                    let cx = self.cx();
                    self.lobby.game_ended(&cx, done);
                }
                LobbyMsg::Refused { .. } => {}
                other => panic!("seed {}: unexpected lobby message {other:?}", self.seed),
            }
        }
    }

    fn shard_of(&self, game: u64) -> usize {
        shard_of(game, u32::try_from(self.shards.len()).unwrap()) as usize
    }

    fn create(&mut self, header: CreateRec) {
        let player = |user: u64| PlayerInit {
            name: format!("u{user}").into(),
            rating: 1500,
            conn: None,
        };
        let (white, black) = (player(header.white), player(header.black));
        let shard = self.shard_of(header.game_id);
        self.step(
            shard,
            Input::CreateGame(Box::new(CreateGame {
                header,
                white,
                black,
            })),
        );
    }

    fn handle(&mut self, out: Vec<Out>) {
        for item in out {
            if let Out::Create(game) = item {
                self.create(game.header);
            }
        }
    }

    /// A game made outside the lobby's pools (as a challenge would be), registered like one.
    fn begin(&mut self, game: u64, white: u64, black: u64) {
        assert!(self.live.try_begin(game, white, black));
        self.create(CreateRec {
            game_id: game,
            white,
            black,
            initial_cs: 18_000,
            increment_cs: 0,
            rated: false,
            perf: 3,
            start_ms: UNIX_BASE_MS + self.now_ms,
            flags: 0,
            source_id: 0,
        });
    }

    fn seek(&mut self, user: u64, rated: bool) -> Result<(), ErrCode> {
        let cx = self.cx();
        let who = Self::who(user);
        let req = Req {
            t: 180,
            i: 0,
            rated,
            col: ColorPref::Random,
        };
        let gated = self.lobby.gate_seek(&cx, &who, req)?;
        let mut out = Vec::new();
        let rating = Rated {
            rating: 1500,
            provisional: false,
        };
        self.lobby.add_seek(&cx, &who, gated, rating, &mut out);
        self.handle(out);
        Ok(())
    }

    fn wave(&mut self) {
        let cx = self.cx();
        let mut out = Vec::new();
        self.lobby.wave(&cx, &mut out);
        self.handle(out);
    }

    fn advance(&mut self, ms: u64) {
        self.now_ms += ms;
        for shard in 0..self.shards.len() {
            self.step(shard, Input::Tick);
        }
    }

    /// One writer pass: the buffers in shard order, at most `max` records, a pass that stops
    /// before a shard leaves it for the next pass (which starts at shard 0 again). Returns false
    /// when the process died in it.
    fn write(&mut self, max: usize, pass: Pass) -> bool {
        let mut left = max.max(1);
        let mut taken: Vec<(usize, Vec<JournalRec>)> = Vec::new();
        for (index, shard) in self.shards.iter_mut().enumerate() {
            if left == 0 {
                break;
            }
            let n = left.min(shard.buf.len());
            if n == 0 {
                continue;
            }
            left -= n;
            taken.push((index, shard.buf.drain(..n).collect()));
        }
        let records: Vec<JournalRec> = taken.iter().flat_map(|(_, r)| r.clone()).collect();
        match pass {
            Pass::CrashAfter(n) => {
                for rec in records.into_iter().take(n) {
                    self.durable.push(rec);
                    self.check_durable();
                }
                return false;
            }
            Pass::Commit => self.durable.extend(records),
            Pass::Quarantine(quarantine) => {
                self.durable
                    .extend(records.into_iter().filter(|r| !quarantine(r)));
            }
        }
        self.check_durable();
        for (index, recs) in taken {
            self.shards[index].committed += recs.len() as u64;
            self.release(index);
        }
        true
    }

    /// Writes until every buffer is empty.
    fn flush(&mut self) {
        while self.shards.iter().any(|s| !s.buf.is_empty()) {
            self.write(usize::MAX, Pass::Commit);
        }
    }

    /// The games a restart would bring back, by game id: `Create` committed, `End` not.
    fn recoverable(&self) -> BTreeMap<u64, CreateRec> {
        let mut live = BTreeMap::new();
        for rec in &self.durable {
            match rec {
                JournalRec::Create(c) => {
                    live.insert(c.game_id, c.clone());
                }
                JournalRec::End(e) => {
                    live.remove(&e.game_id);
                }
                JournalRec::Move(_) | JournalRec::Snapshot(_) => {}
            }
        }
        live
    }

    /// The property: a crash now never brings back two live games for one user.
    fn check_durable(&self) {
        let mut by_user: HashMap<u64, Vec<u64>> = HashMap::new();
        for (id, c) in self.recoverable() {
            by_user.entry(c.white).or_default().push(id);
            by_user.entry(c.black).or_default().push(id);
        }
        for (user, games) in by_user {
            assert!(
                games.len() <= 1,
                "seed {}: a crash now recovers {} live games for user {user}: {games:?}",
                self.seed,
                games.len()
            );
        }
    }

    /// `kill -9` and a start: the buffers and gated notices are lost, every recoverable game is
    /// registered and rebuilt, and its snapshot is durable before the lobby takes requests.
    fn restart(&mut self) {
        for shard in &mut self.shards {
            *shard = Shard::new();
        }
        let games = self.recoverable();
        let newest = self
            .durable
            .iter()
            .filter_map(|r| match r {
                JournalRec::Create(c) => GameId::new(c.game_id),
                _ => None,
            })
            .max();
        if let Some(newest) = newest {
            *self.ids.lock().unwrap() = GameIdGen::resume(self.id_key, newest);
        }
        (self.live, self.lobby, self.handler, self.rx) = process(&self.ids);
        let player = |user: u64| PlayerInit {
            name: user.to_string().into(),
            rating: 1500,
            conn: None,
        };
        for header in games.into_values() {
            self.live
                .begin_recovered(header.game_id, header.white, header.black);
            let start = ClockConfig::new(header.initial_cs, header.increment_cs).start_cs();
            let start = u32::try_from(start).unwrap();
            let (white, black) = (player(header.white), player(header.black));
            let shard = self.shard_of(header.game_id);
            self.step(
                shard,
                Input::Recover(Box::new(RecoverIn {
                    snapshot: SnapshotRec {
                        header,
                        moves: Vec::new(),
                        clk_cs: Vec::new(),
                        white_cs: start,
                        black_cs: start,
                        status: CStatus::Started,
                    },
                    tail: Vec::new(),
                    white,
                    black,
                })),
            );
        }
        self.flush();
    }
}

/// A generator key whose first id at `now_ms` lands on `shard` of `shards`.
fn key_for_shard(shard: usize, shards: u32, now_ms: u64) -> u32 {
    (0..)
        .find(|&key| {
            let id = GameIdGen::new(key)
                .next((UNIX_BASE_MS + now_ms) / 1000)
                .unwrap();
            shard_of(id.get(), shards) as usize == shard
        })
        .unwrap()
}

/// The smallest game id on `shard` of `shards`.
fn id_on_shard(shard: usize, shards: u32) -> u64 {
    (1..)
        .find(|&id| shard_of(id, shards) as usize == shard)
        .unwrap()
}

/// Game A (users 1 and 2) on the high shard ends; its `End` waits in that shard's buffer while
/// user 1 seeks and user 3 waits in the pool. The lobby's next id lands on shard 0.
fn ended_on_the_high_shard() -> (World, u64) {
    let key = key_for_shard(0, 2, FIRST_MOVE_MS + 10);
    let mut w = World::new(0, 2, key);
    let a = id_on_shard(1, 2);
    w.begin(a, 1, 2);
    w.flush();
    w.advance(FIRST_MOVE_MS + 10);
    assert!(
        matches!(w.shards[1].buf.back(), Some(JournalRec::End(e)) if e.game_id == a),
        "the End of game A waits in shard 1's buffer"
    );
    (w, a)
}

/// The race of ARCHITECTURE §13 risk 6, case (a): `max_batch_records` cuts a pass after shard
/// 0, so the new game's `Create` commits before the old game's `End`. Players are freed only once
/// that `End` is durable, so the pairing waits and a crash at any instant recovers one live game.
#[test]
fn a_batch_cut_never_commits_a_new_game_before_the_end_of_the_last_one() {
    let (mut w, a) = ended_on_the_high_shard();
    let first = w.seek(1, false);
    assert_eq!(w.seek(3, false), Ok(()));
    w.wave();
    // A backlog: one record per pass, shard 0 first.
    assert!(w.write(1, Pass::Commit));
    assert!(w.write(1, Pass::Commit));
    assert_eq!(
        first,
        Err(ErrCode::AlreadyPlaying),
        "user 1 is playing until the End of game A is durable"
    );
    assert!(
        !w.live.contains(1) && !w.live.contains(2),
        "freed by EndDurable"
    );
    // Now the seek pairs, and the new game is the only live one for user 1 after a crash.
    assert_eq!(w.seek(1, false), Ok(()));
    w.wave();
    let b = w.live.game_of(1).expect("user 1 is paired");
    assert_ne!(b, a);
    w.flush();
    assert_eq!(w.recoverable().into_keys().collect::<Vec<_>>(), [b]);
    w.restart();
    assert_eq!(w.live.game_of(1), Some(b));
    assert_eq!(w.live.game_of(3), Some(b));
    assert!(!w.live.contains(2));
}

/// Case (b): isolate mode writes a batch record by record in shard order, and `kill -9` lands
/// between the two. The `End` and a new game's `Create` can never share a batch, since the
/// `Create` is made only after the `End` committed.
#[test]
fn an_isolate_mode_crash_never_recovers_two_live_games() {
    let (mut w, _) = ended_on_the_high_shard();
    let _ = w.seek(1, false);
    assert_eq!(w.seek(3, false), Ok(()));
    w.wave();
    assert!(!w.write(usize::MAX, Pass::CrashAfter(1)));
    w.restart();
    w.check_durable();
    assert_eq!(w.live.games(), w.recoverable().len());
}

/// D-31: an `End` the store can never hold is quarantined, the batch commits without it and the
/// marks are published, so the players are freed exactly as after a durable `End`.
#[test]
fn a_quarantined_end_still_frees_its_players_once() {
    let (mut w, a) = ended_on_the_high_shard();
    assert!(w.live.contains(1));
    assert!(w.write(
        usize::MAX,
        Pass::Quarantine(|r| matches!(r, JournalRec::End(_)))
    ));
    assert!(!w.live.contains(1) && !w.live.contains(2));
    assert_eq!(w.freed.len(), 1, "one EndDurable for game A");
    assert_eq!(w.lobby.rematch_count(), 1);
    assert!(w.live.game_of(1).is_none() && w.recoverable().contains_key(&a));
}

/// The other ways a game frees its players: a refused creation (at once: nothing was
/// journaled) and a recovery the shard refuses (start-up, before the lobby opens). Each frees
/// once, and a later game of the same players is untouched by a repeated notice.
#[test]
fn refusals_free_their_players_once() {
    let mut w = World::new(0, 1, 1);
    w.begin(10, 1, 2);
    w.flush();
    assert!(w.live.try_begin(11, 3, 4));
    (w.handler)(Notice::CreateRefused {
        game_id: 11,
        why: arena_server::shard::Refusal::Capacity,
    });
    assert!(!w.live.contains(3) && !w.live.contains(4));
    assert_eq!(w.live.game_of(1), Some(10));
    // A repeated refusal of game 11 must not touch the users' next game.
    assert!(w.live.try_begin(12, 3, 4));
    (w.handler)(Notice::CreateRefused {
        game_id: 11,
        why: arena_server::shard::Refusal::Capacity,
    });
    (w.handler)(Notice::RecoverRefused {
        game_id: 11,
        why: arena_server::shard::Refusal::Capacity,
    });
    assert_eq!(w.live.game_of(3), Some(12));
    // Game 10 ends: freed by its EndDurable, once.
    w.advance(FIRST_MOVE_MS + 10);
    assert!(w.live.contains(1));
    w.flush();
    assert!(!w.live.contains(1) && !w.live.contains(2));
    assert_eq!(w.freed.len(), 1);
}

/// Random seeks, waves, game ends, writer passes of random size (a backlog cuts them), isolate
/// mode crashes and restarts: a crash at any instant never recovers two live games for one user,
/// and the index after a restart holds exactly the recovered games.
fn run_seed(seed: u64) -> (u64, u64) {
    let mut rng = seed
        .wrapping_mul(0x9E37_79B9_7F4A_7C15)
        .wrapping_add(0xD1B5_4A32_D192_ED03);
    let mut next = move |n: u64| {
        rng ^= rng << 13;
        rng ^= rng >> 7;
        rng ^= rng << 17;
        rng % n.max(1)
    };
    let shards = 1 + next(4) as usize;
    let mut w = World::new(seed, shards, u32::try_from(seed % 1000).unwrap());
    let users = 6 + next(10);
    let mut crashes = 0;
    for _ in 0..400 {
        match next(10) {
            0..=3 => {
                let _ = w.seek(1 + next(users), next(4) == 0);
            }
            4 => w.wave(),
            5 => w.advance(1_000 + next(FIRST_MOVE_MS)),
            6..=7 => {
                let max = 1 + next(4) as usize;
                w.write(max, Pass::Commit);
            }
            8 => w.flush(),
            _ => {
                if next(2) == 0 {
                    let max = if next(2) == 0 {
                        usize::MAX
                    } else {
                        1 + next(6) as usize
                    };
                    w.write(max, Pass::CrashAfter(next(4) as usize));
                }
                crashes += 1;
                w.restart();
                assert_eq!(
                    w.live.games(),
                    w.recoverable().len(),
                    "seed {seed}: the index holds exactly the recovered games"
                );
            }
        }
    }
    (crashes, w.freed.len() as u64)
}

#[test]
fn no_user_ever_holds_two_live_games_across_random_crashes() {
    let seeds: u64 = std::env::var("LIVE_SEEDS")
        .ok()
        .and_then(|s| s.parse().ok())
        .unwrap_or(300);
    let (mut crashes, mut ended) = (0, 0);
    for seed in 0..seeds {
        let (c, e) = run_seed(seed);
        crashes += c;
        ended += e;
    }
    assert!(crashes > seeds, "the runs crashed ({crashes})");
    assert!(
        ended > seeds,
        "games ended and freed their players ({ended})"
    );
}

/// How long after a game's result its players wait to be free, in commits: they are freed by
/// the very commit that makes the `End` durable, which also releases the `end` frame, so a
/// player never sees the result while still counted as playing.
#[test]
fn players_are_free_at_the_commit_that_releases_the_end() {
    let (mut w, _) = ended_on_the_high_shard();
    assert!(w.live.contains(1) && w.shards[1].held.len() == 1);
    assert!(w.write(usize::MAX, Pass::Commit));
    assert!(!w.live.contains(1));
    assert!(w.shards[1].held.is_empty());
    assert_eq!(w.freed, [w.now_ms], "freed at the commit, no later");
}
