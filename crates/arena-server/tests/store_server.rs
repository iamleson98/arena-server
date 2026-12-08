//! The server over the real SQLite store (slice 7a): the journal driver, start-up recovery,
//! rotation, store failures, shutdown, supervision and backups. Real TLS WebSocket clients with
//! signed tickets, real databases in temp directories. A "crash" drops the whole server runtime
//! without any shutdown code running.

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::Ordering;
use std::time::Duration;

use arena_core::codec::CreateRec;
use arena_core::ids::GameId;
use arena_server::auth::{Auth, Keyring, ResumeKeys, TicketSigner, TicketSpec};
use arena_server::config::Config;
use arena_server::conn::unix_ms;
use arena_server::registry::NoticeHandler;
use arena_server::shard::{CreateGame, Input, PlayerInit};
use arena_server::startup::{JournalMode, Running, StartParams, recover_and_start};
use arena_server::tls::{TlsState, server_config};
use arena_store::{Store, StoreConfig};
use futures_util::{SinkExt, StreamExt};
use rustls::RootCertStore;
use rustls::crypto::aws_lc_rs;
use rustls::pki_types::{PrivateKeyDer, ServerName};
use serde_json::{Value, json};
use tokio::net::{TcpListener, TcpStream};
use tokio::runtime::Runtime;
use tokio::time::timeout;
use tokio_rustls::TlsConnector;
use tokio_rustls::client::TlsStream;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::{WebSocketStream, client_async};

const WAIT: Duration = Duration::from_secs(10);
const PERF: u8 = 1;

/// Keys and certificate shared by every server of a test (a restarted server accepts the same
/// portal's tickets).
struct World {
    signer: TicketSigner,
    public: [u8; 32],
    cert: rcgen::CertifiedKey<rcgen::KeyPair>,
    connector: TlsConnector,
}

impl World {
    fn new() -> Self {
        let (signer, public) = TicketSigner::generate("portal-1").unwrap();
        let cert = rcgen::generate_simple_self_signed(vec!["localhost".to_owned()]).unwrap();
        let mut roots = RootCertStore::empty();
        roots.add(cert.cert.der().clone()).unwrap();
        let client =
            rustls::ClientConfig::builder_with_provider(Arc::new(aws_lc_rs::default_provider()))
                .with_safe_default_protocol_versions()
                .unwrap()
                .with_root_certificates(roots)
                .with_no_client_auth();
        Self {
            signer,
            public,
            cert,
            connector: TlsConnector::from(Arc::new(client)),
        }
    }

    fn config(db: &Path, tweak: impl FnOnce(&mut Config)) -> Config {
        let mut config = Config::default();
        config.shards.count = 4;
        config.shards.queue = 256;
        config.limits.registry_shards = 4;
        config.limits.shutdown_grace_ms = 200;
        config.limits.per_ip_sockets = 1000;
        config.limits.max_sockets = 10_000;
        config.limits.new_conn_per_s = 10_000;
        config.limits.new_conn_burst = 10_000;
        config.store.path = db.to_owned();
        config.validate().unwrap();
        // After the validation: a test may set what production refuses (a backup every second).
        tweak(&mut config);
        config
    }

    /// Starts a server on its own runtime (so a test can kill it).
    async fn start(&self, rt: &ServerRt, db: &Path, tweak: impl FnOnce(&mut Config)) -> Running {
        let config = Self::config(db, tweak);
        let mut keyring = Keyring::new();
        keyring.insert("portal-1", &self.public).unwrap();
        let auth = Arc::new(Auth::new(
            keyring,
            ResumeKeys::new(vec![9; 32], None).unwrap(),
            unix_ms(),
            &config.auth,
        ));
        let key = PrivateKeyDer::try_from(self.cert.signing_key.serialize_der()).unwrap();
        let tls = Arc::new(TlsState::new(
            server_config(vec![self.cert.cert.der().clone()], key, true).unwrap(),
        ));
        rt.runtime()
            .spawn(async move {
                reopened(|| async {
                    let params = StartParams {
                        auth: Arc::clone(&auth),
                        tls: Arc::clone(&tls),
                        listener: TcpListener::bind("127.0.0.1:0").await.unwrap(),
                        notices: Arc::new(|_| {}) as NoticeHandler,
                    };
                    recover_and_start(&config, params).await
                })
                .await
                .unwrap()
            })
            .await
            .unwrap()
    }

    fn ticket(&self, user: u64, name: &str) -> String {
        self.signer.sign(&TicketSpec::new(user, name, unix_ms()))
    }

    async fn login(&self, running: &Running, user: u64, name: &str) -> Client {
        let addr = running.server.local_addr();
        let tcp = TcpStream::connect(addr).await.unwrap();
        let tls = self
            .connector
            .connect(ServerName::try_from("localhost").unwrap(), tcp)
            .await
            .unwrap();
        let request = format!("wss://localhost:{}/ws", addr.port())
            .into_client_request()
            .unwrap();
        let (ws, _) = client_async(request, tls).await.unwrap();
        let mut client = Client { ws };
        client
            .send(json!({"t": "auth", "d": {"ticket": self.ticket(user, name)}}))
            .await;
        assert_eq!(client.recv().await["t"], "hello");
        client
    }
}

struct Client {
    ws: WebSocketStream<TlsStream<TcpStream>>,
}

impl Client {
    async fn send(&mut self, value: Value) {
        self.ws
            .send(Message::text(value.to_string()))
            .await
            .unwrap();
    }

    async fn recv(&mut self) -> Value {
        loop {
            match timeout(WAIT, self.ws.next())
                .await
                .expect("a frame within the wait")
            {
                Some(Ok(Message::Text(text))) => return serde_json::from_str(&text).unwrap(),
                Some(Ok(Message::Ping(_) | Message::Pong(_))) => {}
                other => panic!("expected a text frame, got {other:?}"),
            }
        }
    }

    async fn recv_until(&mut self, kind: &str) -> Value {
        loop {
            let frame = self.recv().await;
            if frame["t"] == kind {
                return frame;
            }
        }
    }

    /// Nothing but pings arrives for `wait`; other frames are returned.
    async fn quiet_for(&mut self, wait: Duration, kind: &str) -> bool {
        let deadline = tokio::time::Instant::now() + wait;
        loop {
            let left = deadline.saturating_duration_since(tokio::time::Instant::now());
            match timeout(left, self.ws.next()).await {
                Err(_) => return true,
                Ok(Some(Ok(Message::Ping(_) | Message::Pong(_)))) => {}
                Ok(Some(Ok(Message::Text(text)))) => {
                    let frame: Value = serde_json::from_str(&text).unwrap();
                    if frame["t"] == kind {
                        return false;
                    }
                }
                Ok(other) => panic!("unexpected {other:?}"),
            }
        }
    }

    async fn sub(&mut self, gid: &str) -> Value {
        self.send(json!({"t": "sub", "d": {"k": "game", "id": gid}}))
            .await;
        self.recv_until("full").await
    }

    async fn play(&mut self, gid: &str, uci: &str) {
        self.send(json!({"t": "move", "d": {"g": gid, "u": uci}}))
            .await;
    }
}

/// A new game id from the running server's generator.
fn next_id(running: &Running) -> GameId {
    let secs = unix_ms() / 1000;
    running.id_gen.lock().unwrap().next(secs).unwrap()
}

async fn create_game(running: &Running, id: GameId, white: (u64, &str), black: (u64, &str)) {
    let registry = &running.server.ctx.registry;
    let player = |(user, name): (u64, &str)| PlayerInit {
        name: name.into(),
        rating: 1500,
        conn: registry.newest_conn(user),
    };
    let create = Input::CreateGame(Box::new(CreateGame {
        header: CreateRec {
            game_id: id.get(),
            white: white.0,
            black: black.0,
            initial_cs: 18_000,
            increment_cs: 0,
            rated: true,
            perf: PERF,
            start_ms: unix_ms(),
            flags: 0,
            source_id: 0,
        },
        white: player(white),
        black: player(black),
    }));
    running
        .server
        .shard_for(id.get())
        .tx
        .send(create)
        .await
        .unwrap();
}

/// Waits until every record the shards produced so far is committed.
async fn settled(running: &Running) {
    let deadline = tokio::time::Instant::now() + WAIT;
    loop {
        let durable = running.server.shards.iter().all(|s| {
            let j = &s.shared.journal;
            j.pending_since().0 == 0 && j.committed() >= j.taken()
        });
        if durable {
            return;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "the journal did not settle"
        );
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
}

async fn eventually(what: &str, mut ready: impl FnMut() -> bool) {
    let deadline = tokio::time::Instant::now() + WAIT;
    while !ready() {
        assert!(tokio::time::Instant::now() < deadline, "timed out: {what}");
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}

/// The runtime a server lives on. Dropping it (end of a test) never blocks the test's own
/// runtime; [`crash`] kills it on purpose.
struct ServerRt(Option<Runtime>);

impl ServerRt {
    fn runtime(&self) -> &Runtime {
        self.0.as_ref().expect("runtime is alive")
    }
}

impl Drop for ServerRt {
    fn drop(&mut self) {
        if let Some(rt) = self.0.take() {
            rt.shutdown_background();
        }
    }
}

fn server_runtime() -> ServerRt {
    ServerRt(Some(
        tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .enable_all()
            .build()
            .unwrap(),
    ))
}

/// Kills the server: its runtime goes away with every task in whatever state it was in (no
/// shutdown code runs), and the database lock is free again when this returns.
async fn crash(mut rt: ServerRt, running: Running) {
    drop(running);
    let runtime = rt.0.take().expect("runtime is alive");
    tokio::task::spawn_blocking(move || runtime.shutdown_timeout(Duration::from_secs(5)))
        .await
        .unwrap();
}

/// Runs `attempt` until it succeeds, for at most 5 s. A dropped or stopped instance closes its
/// pool connections on sqlx's worker threads, so on a fast runner an immediate reopen of the
/// database can still see it locked; a real restart is a new process.
async fn reopened<T, E, F>(mut attempt: impl FnMut() -> F) -> Result<T, E>
where
    F: std::future::Future<Output = Result<T, E>>,
{
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    loop {
        match attempt().await {
            Err(_) if tokio::time::Instant::now() < deadline => {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
            other => return other,
        }
    }
}

fn db_path(dir: &tempfile::TempDir) -> PathBuf {
    dir.path().join("data").join("arena.db")
}

/// A short rotation so a test sees several.
fn fast_rotation(config: &mut Config) {
    config.store.rotation_period_ms = 1_000;
    config.journal.rotation_spread_ms = 200;
    config.journal.rotation_step_ms = 20;
}

const MATE: [&str; 4] = ["f2f3", "e7e5", "g2g4", "d8h4"];

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_game_is_archived_and_rated_and_end_waits_for_the_commit() {
    let world = World::new();
    let dir = tempfile::tempdir().unwrap();
    let db = db_path(&dir);
    let rt = server_runtime();
    let running = world.start(&rt, &db, |_| {}).await;
    let mut alice = world.login(&running, 1001, "alice").await;
    let mut bob = world.login(&running, 1002, "bob").await;
    let id = next_id(&running);
    let gid = id.to_base62();
    create_game(&running, id, (1001, "alice"), (1002, "bob")).await;
    assert_eq!(alice.recv_until("start").await["d"]["col"], "w");
    bob.recv_until("start").await;

    for (ply, uci) in MATE.into_iter().enumerate() {
        let mover = if ply % 2 == 0 { &mut alice } else { &mut bob };
        mover.play(&gid, uci).await;
        alice.recv_until("move").await;
        bob.recv_until("move").await;
    }
    // `end` is released only once its End record and the archive transaction are committed:
    // the moment a client sees it, the store has the game.
    let reader = running.reader.clone().unwrap();
    for client in [&mut alice, &mut bob] {
        let end = client.recv_until("end").await;
        assert_eq!(end["d"]["st"], "mate");
        let archived = reader.game(id.get()).await.unwrap().expect("archived");
        assert_eq!(archived.moves.len(), 4);
        assert_eq!(archived.summary.header.white, 1001);
    }
    for user in [1001, 1002] {
        let games = reader.user_games(user, None, 10).await.unwrap();
        assert_eq!(games.len(), 1, "user_game row of {user}");
        let rating = reader.rating(user, PERF).await.unwrap();
        assert!(rating.is_some(), "rating row of {user}");
    }
    let white = reader.rating(1001, PERF).await.unwrap().unwrap().display();
    let black = reader.rating(1002, PERF).await.unwrap().unwrap().display();
    assert!(black > white, "black won: {black} vs {white}");
    let m = running.store_metrics.clone().unwrap();
    assert_eq!(m.archived_total.load(Ordering::Relaxed), 1);
    assert!(m.batches_total.load(Ordering::Relaxed) >= 2);
    assert_eq!(m.quarantined_total.load(Ordering::Relaxed), 0);
    assert!(running.server.ctx.admission.is_ready());
    drop((alice, bob));
    running.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn after_a_crash_every_acked_move_is_back_and_play_goes_on() {
    let world = World::new();
    let dir = tempfile::tempdir().unwrap();
    let db = db_path(&dir);
    let rt = server_runtime();
    let first = world.start(&rt, &db, |_| {}).await;
    let mut alice = world.login(&first, 1001, "alice").await;
    let mut bob = world.login(&first, 1002, "bob").await;
    let id = next_id(&first);
    let gid = id.to_base62();
    create_game(&first, id, (1001, "alice"), (1002, "bob")).await;
    alice.recv_until("start").await;
    bob.recv_until("start").await;
    for (ply, uci) in MATE[..2].iter().enumerate() {
        let mover = if ply % 2 == 0 { &mut alice } else { &mut bob };
        mover.play(&gid, uci).await;
        alice.recv_until("move").await;
        bob.recv_until("move").await;
    }
    settled(&first).await;
    let old_secs = id.secs();
    drop((alice, bob));
    crash(rt, first).await;

    let rt = server_runtime();
    let second = world.start(&rt, &db, |_| {}).await;
    let m = second.store_metrics.clone().unwrap();
    assert_eq!(m.start_recovered_games.load(Ordering::Relaxed), 1);
    assert!(
        next_id(&second).secs() > old_secs,
        "ids resume past the database"
    );
    let mut alice = world.login(&second, 1001, "alice").await;
    let mut bob = world.login(&second, 1002, "bob").await;
    let full = alice.sub(&gid).await;
    assert_eq!(full["d"]["moves"], "f2f3 e7e5", "{full}");
    bob.sub(&gid).await;
    for (ply, uci) in MATE[2..].iter().enumerate() {
        let mover = if ply % 2 == 0 { &mut alice } else { &mut bob };
        mover.play(&gid, uci).await;
        alice.recv_until("move").await;
        bob.recv_until("move").await;
    }
    let end = alice.recv_until("end").await;
    assert_eq!(end["d"]["st"], "mate");
    let reader = second.reader.clone().unwrap();
    let archived = reader.game(id.get()).await.unwrap().expect("archived");
    assert_eq!(archived.moves.len(), 4);
    drop((alice, bob));
    second.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn games_survive_several_rotations_and_a_crash() {
    let world = World::new();
    let dir = tempfile::tempdir().unwrap();
    let db = db_path(&dir);
    let rt = server_runtime();
    let first = world.start(&rt, &db, fast_rotation).await;
    let m = first.store_metrics.clone().unwrap();
    let plies = [
        "e2e4", "e7e5", "g1f3", "b8c6", "f1c4", "g8f6", "d2d3", "f8c5",
    ];
    let mut games = Vec::new();
    for n in 0..4u64 {
        let (w, b) = (2000 + 2 * n, 2001 + 2 * n);
        let white = world.login(&first, w, "w").await;
        let black = world.login(&first, b, "b").await;
        let id = next_id(&first);
        create_game(&first, id, (w, "w"), (b, "b")).await;
        games.push((id.get(), id.to_base62(), white, black));
    }
    for (_, _, white, black) in &mut games {
        white.recv_until("start").await;
        black.recv_until("start").await;
    }
    for (ply, uci) in plies.iter().enumerate() {
        for (_, gid, white, black) in &mut games {
            let mover = if ply % 2 == 0 {
                &mut *white
            } else {
                &mut *black
            };
            mover.play(gid, uci).await;
            white.recv_until("move").await;
            black.recv_until("move").await;
        }
        tokio::time::sleep(Duration::from_millis(450)).await;
    }
    eventually("three rotations", || {
        m.rotations_total.load(Ordering::Relaxed) >= 3
    })
    .await;
    assert_eq!(m.rotation_failures_total.load(Ordering::Relaxed), 0);
    settled(&first).await;
    let ids: Vec<(u64, String)> = games.iter().map(|g| (g.0, g.1.clone())).collect();
    drop(games);
    crash(rt, first).await;

    let rt = server_runtime();
    let second = world.start(&rt, &db, fast_rotation).await;
    assert_eq!(
        second
            .store_metrics
            .as_ref()
            .unwrap()
            .start_recovered_games
            .load(Ordering::Relaxed),
        4
    );
    let expected = plies.join(" ");
    for (n, (_, gid)) in ids.iter().enumerate() {
        let mut watcher = world.login(&second, 3000 + n as u64, "watcher").await;
        let full = watcher.sub(gid).await;
        assert_eq!(full["d"]["moves"], expected.as_str(), "game {n}");
    }
    // The recovered games rotate too: the recovery's own snapshots are what keeps them.
    let m2 = second.store_metrics.clone().unwrap();
    eventually("a rotation after recovery", || {
        m2.rotations_total.load(Ordering::Relaxed) >= 2
    })
    .await;
    second.shutdown().await;
}

/// A second connection holds the database's write lock: every batch of the driver fails with
/// SQLITE_BUSY.
async fn lock_database(db: &Path) -> sqlx::SqliteConnection {
    use sqlx::ConnectOptions;
    let mut conn = sqlx::sqlite::SqliteConnectOptions::new()
        .filename(db)
        .busy_timeout(Duration::from_secs(2))
        .connect()
        .await
        .unwrap();
    sqlx::query("BEGIN IMMEDIATE")
        .execute(&mut conn)
        .await
        .unwrap();
    conn
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_failing_store_sheds_then_goes_unready_and_recovers_with_nothing_lost() {
    let world = World::new();
    let dir = tempfile::tempdir().unwrap();
    let db = db_path(&dir);
    let rt = server_runtime();
    let running = world
        .start(&rt, &db, |c| {
            c.store.writer_busy_timeout_ms = 5;
            c.store.busy_retries = 1;
            c.store.busy_backoff_ms = 1;
            c.journal.not_ready_after_ms = 500;
            c.journal.backoff_initial_ms = 10;
            c.journal.backoff_cap_ms = 50;
            c.journal.reopen_after_failures = 3;
        })
        .await;
    let admission = Arc::clone(&running.server.ctx.admission);
    let m = running.store_metrics.clone().unwrap();
    let mut alice = world.login(&running, 1001, "alice").await;
    let mut bob = world.login(&running, 1002, "bob").await;
    let id = next_id(&running);
    let gid = id.to_base62();
    create_game(&running, id, (1001, "alice"), (1002, "bob")).await;
    alice.recv_until("start").await;
    bob.recv_until("start").await;
    assert!(admission.is_ready() && !admission.is_shedding_games());

    let mut lock = lock_database(&db).await;
    // The whole game is played while nothing can be written: moves are acked in memory ...
    for (ply, uci) in MATE.into_iter().enumerate() {
        let mover = if ply % 2 == 0 { &mut alice } else { &mut bob };
        mover.play(&gid, uci).await;
        alice.recv_until("move").await;
        bob.recv_until("move").await;
    }
    // ... shedding starts at once, readiness goes after the grace ...
    eventually("shedding on", || {
        admission.is_shedding_games() && admission.is_shedding()
    })
    .await;
    assert_eq!(m.shedding_games.load(Ordering::Relaxed), 1);
    eventually("not ready", || !admission.is_ready()).await;
    assert_eq!(m.store_down.load(Ordering::Relaxed), 1);
    assert!(m.commit_failures_total.load(Ordering::Relaxed) >= 3);
    eventually("the writer connection was rebuilt", || {
        m.reopens_total.load(Ordering::Relaxed) >= 1
    })
    .await;
    // ... and the result is not announced before it is durable.
    assert!(alice.quiet_for(Duration::from_millis(300), "end").await);
    assert!(
        running
            .reader
            .as_ref()
            .unwrap()
            .game(id.get())
            .await
            .unwrap()
            .is_none()
    );

    sqlx::query("ROLLBACK").execute(&mut lock).await.unwrap();
    assert_eq!(alice.recv_until("end").await["d"]["st"], "mate");
    eventually("recovered", || {
        admission.is_ready() && !admission.is_shedding_games() && !admission.is_shedding()
    })
    .await;
    assert_eq!(m.store_down.load(Ordering::Relaxed), 0);
    assert_eq!(m.consecutive_failures.load(Ordering::Relaxed), 0);
    let archived = running
        .reader
        .as_ref()
        .unwrap()
        .game(id.get())
        .await
        .unwrap()
        .expect("archived after the outage");
    assert_eq!(archived.moves.len(), 4);
    drop((alice, bob));
    running.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn journal_age_sheds_games_then_sockets_and_clears_when_written() {
    let world = World::new();
    let dir = tempfile::tempdir().unwrap();
    let rt = server_runtime();
    // A slow tick: records wait in the buffers, so `journal_age` grows without any failure.
    let running = world
        .start(&rt, &db_path(&dir), |c| {
            c.journal.tick_ms = 1_000;
            c.journal.shed_games_age_ms = 50;
            c.journal.shed_sockets_age_ms = 200;
        })
        .await;
    let admission = Arc::clone(&running.server.ctx.admission);
    let mut alice = world.login(&running, 1001, "alice").await;
    let mut bob = world.login(&running, 1002, "bob").await;
    create_game(&running, next_id(&running), (1001, "alice"), (1002, "bob")).await;
    eventually("games shed", || admission.is_shedding_games()).await;
    eventually("sockets shed", || admission.is_shedding()).await;
    assert!(admission.is_ready(), "shedding alone is not unreadiness");
    alice.recv_until("start").await;
    bob.recv_until("start").await;
    eventually("shedding cleared", || {
        !admission.is_shedding_games() && !admission.is_shedding()
    })
    .await;
    drop((alice, bob));
    running.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_lobby_refuses_seeks_while_the_journal_sheds_new_games() {
    let world = World::new();
    let dir = tempfile::tempdir().unwrap();
    let rt = server_runtime();
    // A slow tick: records wait in the buffers, so `journal_age` passes the games threshold
    // without any failure; the sockets threshold is out of reach so carol can log in.
    let running = world
        .start(&rt, &db_path(&dir), |c| {
            c.journal.tick_ms = 1_000;
            c.journal.shed_games_age_ms = 50;
            c.journal.shed_sockets_age_ms = 60_000;
        })
        .await;
    let admission = Arc::clone(&running.server.ctx.admission);
    let mut carol = world.login(&running, 1003, "carol").await;
    create_game(&running, next_id(&running), (1001, "alice"), (1002, "bob")).await;
    eventually("games shed", || admission.is_shedding_games()).await;
    carol
        .send(json!({"t": "seek", "d": {"t": 300, "i": 0, "rated": false}}))
        .await;
    assert_eq!(carol.recv_until("err").await["d"]["c"], "busy");
    eventually("shedding cleared", || !admission.is_shedding_games()).await;
    carol
        .send(json!({"t": "seek", "d": {"t": 300, "i": 0, "rated": false}}))
        .await;
    carol.recv_until("seek-ok").await;
    drop(carol);
    running.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_stop_during_an_outage_reports_the_records_it_could_not_write() {
    let world = World::new();
    let dir = tempfile::tempdir().unwrap();
    let db = db_path(&dir);
    let rt = server_runtime();
    let running = world
        .start(&rt, &db, |c| {
            c.store.writer_busy_timeout_ms = 5;
            c.store.busy_retries = 1;
            c.store.busy_backoff_ms = 1;
            c.journal.backoff_initial_ms = 10;
            c.journal.backoff_cap_ms = 50;
            c.journal.final_flush_timeout_ms = 300;
        })
        .await;
    let m = running.store_metrics.clone().unwrap();
    let mut alice = world.login(&running, 1001, "alice").await;
    let mut bob = world.login(&running, 1002, "bob").await;
    let id = next_id(&running);
    let gid = id.to_base62();
    create_game(&running, id, (1001, "alice"), (1002, "bob")).await;
    alice.recv_until("start").await;
    bob.recv_until("start").await;
    let mut lock = lock_database(&db).await;
    alice.play(&gid, MATE[0]).await;
    alice.recv_until("move").await;
    bob.play(&gid, MATE[1]).await;
    bob.recv_until("move").await;
    eventually("the store is failing", || {
        m.commit_failures_total.load(Ordering::Relaxed) >= 1
    })
    .await;
    drop((alice, bob));
    let report = running.shutdown().await;
    assert!(report.lost_records > 0, "{report:?}");
    // The binary turns this into a non-zero exit (`main`: lost_records > 0).
    sqlx::query("ROLLBACK").execute(&mut lock).await.unwrap();
    drop(lock);
    let cfg = StoreConfig::new(&db);
    assert!(
        reopened(|| Store::open(&cfg)).await.is_ok(),
        "the database was released"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_graceful_stop_flushes_every_buffer_and_empties_the_wal() {
    let world = World::new();
    let dir = tempfile::tempdir().unwrap();
    let db = db_path(&dir);
    let rt = server_runtime();
    let running = world.start(&rt, &db, |_| {}).await;
    let mut alice = world.login(&running, 1001, "alice").await;
    let mut bob = world.login(&running, 1002, "bob").await;
    let id = next_id(&running);
    let gid = id.to_base62();
    create_game(&running, id, (1001, "alice"), (1002, "bob")).await;
    alice.recv_until("start").await;
    bob.recv_until("start").await;
    for (ply, uci) in MATE[..3].iter().enumerate() {
        let mover = if ply % 2 == 0 { &mut alice } else { &mut bob };
        mover.play(&gid, uci).await;
        alice.recv_until("move").await;
        bob.recv_until("move").await;
    }
    // No settling: the last moves may still sit in a buffer when the stop begins.
    drop((alice, bob));
    let report = running.shutdown().await;
    assert_eq!(report.lost_records, 0, "{report:?}");
    assert!(report.error.is_none() && report.checkpointed, "{report:?}");
    let wal = db.with_file_name("arena.db-wal");
    assert!(std::fs::metadata(&wal).map_or(true, |m| m.len() == 0));

    let cfg = StoreConfig::new(&db);
    let store = reopened(|| Store::open(&cfg)).await.unwrap();
    let recovery = store.reader.recover().await.unwrap();
    assert_eq!(recovery.games.len(), 1);
    assert_eq!(
        recovery.games[0].snapshot.moves.len() + recovery.games[0].tail.len(),
        3
    );
}

/// A game ends, the server stops gracefully and starts again: a client that missed the `end`
/// (or any user) asks with `sub` and is answered from the archive, with the documented `arch`
/// frame, instead of `err gone`.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn after_a_graceful_restart_sub_for_a_finished_game_gets_the_archived_end() {
    let world = World::new();
    let dir = tempfile::tempdir().unwrap();
    let db = db_path(&dir);
    let rt = server_runtime();
    let first = world.start(&rt, &db, |_| {}).await;
    let mut alice = world.login(&first, 1001, "alice").await;
    let mut bob = world.login(&first, 1002, "bob").await;
    let id = next_id(&first);
    let gid = id.to_base62();
    let unarchived = next_id(&first).to_base62();
    create_game(&first, id, (1001, "alice"), (1002, "bob")).await;
    alice.recv_until("start").await;
    bob.recv_until("start").await;
    for (ply, uci) in MATE.into_iter().enumerate() {
        let mover = if ply % 2 == 0 { &mut alice } else { &mut bob };
        mover.play(&gid, uci).await;
        alice.recv_until("move").await;
        bob.recv_until("move").await;
    }
    let live_end = alice.recv_until("end").await;
    drop((alice, bob));
    let archived = first
        .reader
        .clone()
        .unwrap()
        .game(id.get())
        .await
        .unwrap()
        .expect("archived");
    first.shutdown().await;
    drop(rt);

    let rt = server_runtime();
    let second = world.start(&rt, &db, |_| {}).await;
    // The game is not in memory any more; a player and an outsider ask.
    for (user, name) in [(1001, "alice"), (1003, "carol")] {
        let mut client = world.login(&second, user, name).await;
        client
            .send(json!({"t": "sub", "d": {"k": "game", "id": gid}}))
            .await;
        let end = client.recv_until("end").await;
        let d = &end["d"];
        assert_eq!(
            (d["g"].as_str(), d["v"].as_u64(), d["arch"].as_bool()),
            (Some(gid.as_str()), Some(5), Some(true))
        );
        assert_eq!(
            (d["st"].as_str(), d["res"].as_str()),
            (Some("mate"), Some("0-1"))
        );
        assert_eq!(
            (d["c"]["w"].as_u64(), d["c"]["b"].as_u64()),
            (
                Some(u64::from(archived.clk_cs[2])),
                Some(u64::from(archived.clk_cs[3]))
            )
        );
        assert_eq!(
            d["c"], live_end["d"]["c"],
            "the live end showed the same clocks"
        );

        // A game the archive does not hold is `gone`, with its id.
        client
            .send(json!({"t": "sub", "d": {"k": "game", "id": unarchived}}))
            .await;
        let gone = client.recv_until("err").await;
        assert_eq!(
            (gone["d"]["c"].as_str(), gone["d"]["g"].as_str()),
            (Some("gone"), Some(unarchived.as_str()))
        );
    }
    // Answers without a seat do not use up the socket's 16 subscriptions.
    let mut carol = world.login(&second, 1003, "carol").await;
    for _ in 0..20 {
        let missing = next_id(&second).to_base62();
        carol
            .send(json!({"t": "sub", "d": {"k": "game", "id": missing}}))
            .await;
        let answer = carol.recv_until("err").await;
        assert_eq!(answer["d"]["c"], "gone", "{answer}");
    }
    let archive = second.archive.clone().unwrap();
    let mut hits = 0;
    archive.visit(|name, _, value| {
        if name == "arena_archive_answer_hits_total" {
            hits = value;
        }
    });
    assert_eq!(hits, 2);
    second.shutdown().await;
}

/// A draw accepted during the drain would be a result whose `end` frame the closing sockets
/// cannot carry. The shard freezes its games: the command is `busy`, the game is not ended, and
/// after the restart it is still live.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_draw_accepted_during_the_drain_is_busy_and_the_game_survives_the_restart() {
    let world = World::new();
    let dir = tempfile::tempdir().unwrap();
    let db = db_path(&dir);
    let rt = server_runtime();
    let first = world
        .start(&rt, &db, |c| c.limits.shutdown_grace_ms = 5_000)
        .await;
    let mut alice = world.login(&first, 1001, "alice").await;
    let mut bob = world.login(&first, 1002, "bob").await;
    let id = next_id(&first);
    let gid = id.to_base62();
    create_game(&first, id, (1001, "alice"), (1002, "bob")).await;
    alice.recv_until("start").await;
    bob.recv_until("start").await;
    for (ply, uci) in MATE[..2].iter().enumerate() {
        let mover = if ply % 2 == 0 { &mut alice } else { &mut bob };
        mover.play(&gid, uci).await;
        alice.recv_until("move").await;
        bob.recv_until("move").await;
    }
    alice
        .send(json!({"t": "draw-offer", "d": {"g": gid}}))
        .await;
    bob.recv_until("offer").await;
    settled(&first).await;

    let stopping = tokio::spawn(first.shutdown());
    // The socket layer's `reconnect` comes first, the game shard's (the drain has begun) second.
    bob.recv_until("reconnect").await;
    bob.recv_until("reconnect").await;
    bob.send(json!({"t": "draw-accept", "d": {"g": gid}})).await;
    let refused = bob.recv_until("err").await;
    assert_eq!(
        (refused["d"]["c"].as_str(), refused["d"]["g"].as_str()),
        (Some("busy"), Some(gid.as_str()))
    );
    bob.play(&gid, "d7d5").await;
    assert_eq!(bob.recv_until("err").await["d"]["c"], "busy");
    assert!(bob.quiet_for(Duration::from_millis(300), "end").await);
    drop((alice, bob));
    let report = stopping.await.unwrap();
    assert_eq!(report.lost_records, 0, "{report:?}");
    drop(rt);

    let rt = server_runtime();
    let second = world.start(&rt, &db, |_| {}).await;
    assert!(
        second
            .reader
            .clone()
            .unwrap()
            .game(id.get())
            .await
            .unwrap()
            .is_none(),
        "no result was created"
    );
    let mut bob = world.login(&second, 1002, "bob").await;
    let full = bob.sub(&gid).await;
    assert_eq!(full["d"]["st"], "started");
    assert_eq!(full["d"]["moves"], "f2f3 e7e5");
    second.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn quarantined_items_are_counted_and_never_block_the_journal() {
    let world = World::new();
    let dir = tempfile::tempdir().unwrap();
    let db = db_path(&dir);
    let rt = server_runtime();
    let running = world.start(&rt, &db, |_| {}).await;
    // A user id beyond SQLite's integer range can never be stored.
    let mut carol = world.login(&running, 1002, "carol").await;
    let bad = next_id(&running);
    assert!(running.live.try_begin(bad.get(), u64::MAX, 1002));
    create_game(&running, bad, (u64::MAX, "x"), (1002, "carol")).await;
    let m = running.store_metrics.clone().unwrap();
    eventually("quarantined", || {
        m.quarantined_total.load(Ordering::Relaxed) >= 1
    })
    .await;
    settled(&running).await;
    // Its end can never be archived either, and still frees the player (D-31, D-59).
    carol.recv_until("start").await;
    carol
        .send(json!({"t": "abort", "d": {"g": bad.to_base62()}}))
        .await;
    assert_eq!(carol.recv_until("end").await["d"]["st"], "aborted");
    assert!(m.quarantined_games_total.load(Ordering::Relaxed) >= 1);
    assert!(!running.live.contains(1002) && !running.live.contains(u64::MAX));
    drop(carol);
    // The journal carries on: a normal game starts and ends.
    let mut alice = world.login(&running, 1001, "alice").await;
    let mut bob = world.login(&running, 1003, "bob").await;
    let id = next_id(&running);
    let gid = id.to_base62();
    create_game(&running, id, (1001, "alice"), (1003, "bob")).await;
    alice.recv_until("start").await;
    bob.recv_until("start").await;
    alice.play(&gid, "e2e4").await;
    alice.recv_until("move").await;
    settled(&running).await;
    drop((alice, bob));
    running.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_core_task_that_ends_is_reported_to_the_supervisor() {
    let world = World::new();
    let dir = tempfile::tempdir().unwrap();
    let rt = server_runtime();
    let mut running = world.start(&rt, &db_path(&dir), |_| {}).await;
    running.server.shards[0]
        .tx
        .send(Input::Shutdown)
        .await
        .unwrap();
    let exit = timeout(WAIT, running.core_failure()).await.unwrap();
    assert_eq!(exit.task, "shard-0");
    assert!(!exit.panicked);
    running.emergency_stop(Duration::from_secs(5)).await;
    let cfg = StoreConfig::new(db_path(&dir));
    assert!(
        reopened(|| Store::open(&cfg)).await.is_ok(),
        "the emergency stop released the database"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn backups_are_written_pruned_and_valid() {
    let world = World::new();
    let dir = tempfile::tempdir().unwrap();
    let backups = dir.path().join("backups");
    let rt = server_runtime();
    let running = {
        let backups = backups.clone();
        world
            .start(&rt, &db_path(&dir), move |c| {
                c.backup.dir = Some(backups);
                c.backup.interval_s = 1;
                c.backup.keep = 1;
                c.backup.min_free_bytes = 1 << 20;
            })
            .await
    };
    let m = running.store_metrics.clone().unwrap();
    eventually("two backups", || {
        m.backups_total.load(Ordering::Relaxed) >= 2
    })
    .await;
    let files: Vec<_> = std::fs::read_dir(&backups)
        .unwrap()
        .map(|e| e.unwrap().path())
        .filter(|p| p.extension().is_some_and(|e| e == "db"))
        .collect();
    assert_eq!(files.len(), 1, "keep = 1: {files:?}");
    assert!(
        std::fs::read(&files[0])
            .unwrap()
            .starts_with(b"SQLite format 3\0")
    );
    assert_eq!(m.backup_failures_total.load(Ordering::Relaxed), 0);
    assert!(m.disk_free_bytes.load(Ordering::Relaxed) > 0);
    running.shutdown().await;
}

#[test]
fn the_memory_journal_needs_its_flag_and_the_store_needs_a_path() {
    let config = Config::default();
    assert_eq!(JournalMode::select(&config, false), JournalMode::Store);
    assert_eq!(JournalMode::select(&config, true), JournalMode::Memory);
    let mut dev = Config::default();
    dev.dev.memory_journal = true;
    assert_eq!(JournalMode::select(&dev, false), JournalMode::Memory);
    assert!(config.validate_store_path().is_err(), "no store.path");
}
