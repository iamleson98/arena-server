//! The lobby and the REST API end to end (slice 7b): real TLS WebSocket clients with signed
//! tickets seek, get paired, play to mate and read the result back through the HTTP API on the
//! admin listener; revocation, friend challenges, recovery of the live-game index and shedding.

use std::collections::{BTreeSet, HashMap};
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

use arena_core::codec::{FLAG_CHALLENGE, FLAG_REMATCH};
use arena_core::ids::GameId;
use arena_core::season::{Applied, SeasonRules, SeasonState, Skip};
use arena_server::admin;
use arena_server::auth::{Auth, Keyring, ResumeKeys, TicketSigner, TicketSpec};
use arena_server::config::Config;
use arena_server::conn::unix_ms;
use arena_server::lobby::Perf;
use arena_server::registry::NoticeHandler;
use arena_server::rest::ApiKey;
use arena_server::startup::{Running, StartParams, recover_and_start};
use arena_server::tls::{TlsState, server_config};
use arena_store::ArchivedGame;
use futures_util::{SinkExt, StreamExt};
use rustls::RootCertStore;
use rustls::crypto::aws_lc_rs;
use rustls::pki_types::{PrivateKeyDer, ServerName};
use serde_json::{Value, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::runtime::Runtime;
use tokio::time::timeout;
use tokio_rustls::TlsConnector;
use tokio_rustls::client::TlsStream;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::{WebSocketStream, client_async};

const WAIT: Duration = Duration::from_secs(10);
const KEY: &str = "0123456789abcdef0123456789abcdef0123456789abcdef";
/// Fool's mate: white f3 g4, black e5 Qh4#.
const MATE: [&str; 4] = ["f2f3", "e7e5", "g2g4", "d8h4"];

struct World {
    signer: TicketSigner,
    public: [u8; 32],
    cert: rcgen::CertifiedKey<rcgen::KeyPair>,
    connector: TlsConnector,
}

/// A started server and its admin (REST) address.
struct Up {
    running: Running,
    admin: SocketAddr,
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
        config.lobby.wave_ms = 50;
        // Every client here connects from 127.0.0.1: one network. The rule has its own test.
        config.lobby.same_network_rated = false;
        config.store.path = db.to_owned();
        tweak(&mut config);
        config.validate().unwrap();
        config
    }

    /// Starts a server (with its admin listener) on the runtime `rt`.
    async fn start(&self, rt: &ServerRt, db: &Path) -> Up {
        self.start_with(rt, db, |_| {}).await
    }

    async fn start_with(&self, rt: &ServerRt, db: &Path, tweak: impl FnOnce(&mut Config)) -> Up {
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
                let running = reopened(|| async {
                    let params = StartParams {
                        auth: Arc::clone(&auth),
                        tls: Arc::clone(&tls),
                        listener: TcpListener::bind("127.0.0.1:0").await.unwrap(),
                        notices: Arc::new(|_| {}) as NoticeHandler,
                    };
                    recover_and_start(&config, params).await
                })
                .await
                .unwrap();
                let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
                let admin = listener.local_addr().unwrap();
                let app = admin::app(&running, &config, Some(ApiKey::new(KEY).unwrap()));
                tokio::spawn(async move { axum::serve(listener, app).await });
                Up { running, admin }
            })
            .await
            .unwrap()
    }

    fn ticket(&self, user: u64, name: &str, hint: Option<f64>) -> String {
        let mut spec = TicketSpec::new(user, name, unix_ms());
        spec.rating_hint = hint;
        self.signer.sign(&spec)
    }

    /// Logs in with a ticket that carries the device hash `dh`.
    async fn login_on_device(&self, running: &Running, user: u64, name: &str, dh: &str) -> Client {
        let mut spec = TicketSpec::new(user, name, unix_ms());
        spec.device = Some(dh.to_owned());
        let mut client = self.open(running).await;
        client
            .send(json!({"t": "auth", "d": {"ticket": self.signer.sign(&spec)}}))
            .await;
        assert_eq!(client.recv().await["t"], "hello");
        client
    }

    /// Connects and sends the auth frame; the caller reads what comes back.
    async fn connect(&self, running: &Running, user: u64, name: &str) -> Client {
        self.connect_with(running, user, name, None).await
    }

    async fn connect_with(
        &self,
        running: &Running,
        user: u64,
        name: &str,
        hint: Option<f64>,
    ) -> Client {
        let mut client = self.open(running).await;
        client
            .send(json!({"t": "auth", "d": {"ticket": self.ticket(user, name, hint)}}))
            .await;
        client
    }

    /// A TLS WebSocket to the server, before the auth frame.
    async fn open(&self, running: &Running) -> Client {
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
        Client { ws }
    }

    async fn login(&self, running: &Running, user: u64, name: &str) -> Client {
        let mut client = self.connect(running, user, name).await;
        let hello = client.recv().await;
        assert_eq!(hello["t"], "hello", "{hello}");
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

    /// The close code the server ends the socket with.
    async fn close_code(&mut self) -> u16 {
        loop {
            match timeout(WAIT, self.ws.next())
                .await
                .expect("a close within the wait")
            {
                Some(Ok(Message::Close(Some(frame)))) => return u16::from(frame.code),
                Some(Ok(Message::Text(_) | Message::Ping(_) | Message::Pong(_))) => {}
                other => panic!("expected a close frame, got {other:?}"),
            }
        }
    }

    async fn seek(&mut self, t: u32, i: u32, rated: bool) {
        self.send(json!({"t": "seek", "d": {"t": t, "i": i, "rated": rated}}))
            .await;
    }

    async fn play(&mut self, gid: &str, uci: &str) {
        self.send(json!({"t": "move", "d": {"g": gid, "u": uci}}))
            .await;
    }
}

/// One HTTP/1.1 request on a fresh connection; the status and the body.
async fn http(
    addr: SocketAddr,
    method: &str,
    path: &str,
    key: Option<&str>,
    body: &str,
) -> (u16, String) {
    let (status, _, body) = http_full(addr, method, path, key, body).await;
    (status, body)
}

/// Like [`http`], and the response head too.
async fn http_full(
    addr: SocketAddr,
    method: &str,
    path: &str,
    key: Option<&str>,
    body: &str,
) -> (u16, String, String) {
    let mut stream = TcpStream::connect(addr).await.unwrap();
    let auth = key
        .map(|k| format!("Authorization: Bearer {k}\r\n"))
        .unwrap_or_default();
    let request = format!(
        "{method} {path} HTTP/1.1\r\nHost: arena\r\n{auth}Content-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    stream.write_all(request.as_bytes()).await.unwrap();
    let mut raw = Vec::new();
    timeout(WAIT, stream.read_to_end(&mut raw))
        .await
        .expect("the response within the wait")
        .unwrap();
    let text = String::from_utf8(raw).unwrap();
    let (head, body) = text.split_once("\r\n\r\n").expect("a complete response");
    let status = head.split(' ').nth(1).unwrap().parse().unwrap();
    (status, head.to_owned(), body.to_owned())
}

async fn get(addr: SocketAddr, path: &str) -> (u16, Value) {
    let (status, body) = http(addr, "GET", path, Some(KEY), "").await;
    let value = serde_json::from_str(&body).unwrap_or(Value::String(body));
    (status, value)
}

async fn eventually(what: &str, mut ready: impl FnMut() -> bool) {
    let deadline = tokio::time::Instant::now() + WAIT;
    while !ready() {
        assert!(tokio::time::Instant::now() < deadline, "timed out: {what}");
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}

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

/// Kills the server runtime without any shutdown code (a crash).
async fn crash(mut rt: ServerRt, up: Up) {
    drop(up);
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

/// Two users seek, get a game, and tell who is white.
async fn paired(a: &mut Client, b: &mut Client, t: u32, i: u32, rated: bool) -> (String, bool) {
    a.seek(t, i, rated).await;
    assert_eq!(a.recv_until("seek-ok").await["t"], "seek-ok");
    b.seek(t, i, rated).await;
    b.recv_until("seek-ok").await;
    let start_a = a.recv_until("start").await;
    let start_b = b.recv_until("start").await;
    let gid = start_a["d"]["g"].as_str().unwrap().to_owned();
    assert_eq!(start_b["d"]["g"], gid.as_str());
    assert_ne!(start_a["d"]["col"], start_b["d"]["col"]);
    (gid, start_a["d"]["col"] == "w")
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn seekers_are_paired_play_to_mate_and_the_result_is_served_by_the_api() {
    let world = World::new();
    let dir = tempfile::tempdir().unwrap();
    let rt = server_runtime();
    let up = world.start(&rt, &db_path(&dir)).await;
    let (running, admin) = (&up.running, up.admin);
    let mut alice = world.login(running, 1001, "alice").await;
    let mut bob = world.login(running, 1002, "bob").await;
    let (gid, alice_white) = paired(&mut alice, &mut bob, 180, 0, true).await;
    assert!(running.live.contains(1001) && running.live.contains(1002));

    // While the game runs it is not in the archive, and the API says so.
    let (status, body) = get(admin, &format!("/api/v1/games/{gid}")).await;
    assert_eq!(
        (status, &body["code"]),
        (404, &json!("not-found")),
        "{body}"
    );
    let (status, live) = get(admin, "/api/v1/live").await;
    assert_eq!(status, 200);
    assert_eq!(
        (live["games"].as_u64(), live["sockets"].as_u64()),
        (Some(1), Some(2))
    );
    assert_eq!(live["seeks"], 0);

    // A seek while playing is refused; a player who reconnects learns the game from `hello`.
    alice.seek(300, 0, false).await;
    assert_eq!(alice.recv_until("err").await["d"]["c"], "already-playing");
    let mut again = world.connect(running, 1001, "alice").await;
    assert_eq!(again.recv().await["d"]["g"], gid.as_str());
    drop(again);

    let (mut white, mut black) = if alice_white {
        (alice, bob)
    } else {
        (bob, alice)
    };
    for (ply, uci) in MATE.into_iter().enumerate() {
        let mover = if ply % 2 == 0 { &mut white } else { &mut black };
        mover.play(&gid, uci).await;
        white.recv_until("move").await;
        black.recv_until("move").await;
    }
    assert_eq!(white.recv_until("end").await["d"]["st"], "mate");
    black.recv_until("end").await;
    // The commit that releases `end` frees the players first (D-59).
    assert!(!running.live.contains(1001) && !running.live.contains(1002));

    // The API serves the committed result.
    let (status, game) = get(admin, &format!("/api/v1/games/{gid}")).await;
    assert_eq!(status, 200, "{game}");
    assert_eq!(game["id"], gid.as_str());
    assert_eq!(game["moves"], "f2f3 e7e5 g2g4 d8h4");
    assert_eq!(
        (game["st"].as_str(), game["res"].as_str()),
        (Some("mate"), Some("0-1"))
    );
    assert_eq!(game["rated"], true);
    assert_eq!(game["perf_name"], "blitz");
    assert_eq!(game["init"], 18_000);
    assert_eq!(game["rating"]["state"], "applied");
    assert_eq!(game["clk"].as_array().unwrap().len(), 4);
    let (white_id, black_id) = (game["w"].as_str().unwrap(), game["b"].as_str().unwrap());
    assert_ne!(white_id, black_id);
    let (status, pgn) = http(
        admin,
        "GET",
        &format!("/api/v1/games/{gid}.pgn"),
        Some(KEY),
        "",
    )
    .await;
    assert_eq!(status, 200);
    assert!(
        pgn.contains("1. f3") && pgn.contains("Qh4#") && pgn.contains("[Result \"0-1\"]"),
        "{pgn}"
    );

    let (status, feed) = get(admin, "/api/v1/feed?after_seq=0&limit=10").await;
    assert_eq!(status, 200);
    assert_eq!(feed["games"].as_array().unwrap().len(), 1);
    assert_eq!(feed["games"][0]["id"], gid.as_str());
    let seq = feed["next_seq"].as_u64().unwrap();
    assert_eq!(feed["games"][0]["seq"], seq);
    let (status, full) = get(admin, "/api/v1/feed?after_seq=0&limit=10&moves=1").await;
    assert_eq!(status, 200, "{full}");
    assert_eq!(full["next_seq"], seq);
    assert_eq!(
        full["games"][0], game,
        "moves=1 items are the games/{{id}} shape"
    );
    assert!(feed["games"][0].get("moves").is_none() && feed["games"][0].get("clk").is_none());
    let (_, empty) = get(admin, &format!("/api/v1/feed?after_seq={seq}")).await;
    assert_eq!(
        (
            empty["games"].as_array().unwrap().len(),
            empty["next_seq"].as_u64()
        ),
        (0, Some(seq))
    );

    let (status, list) = get(admin, "/api/v1/users/1001/games?limit=1").await;
    assert_eq!(status, 200);
    assert_eq!(list["games"][0]["id"], gid.as_str());
    assert!(
        list["next"].is_string(),
        "a full page carries a cursor: {list}"
    );
    let cursor = list["next"].as_str().unwrap();
    let (_, rest) = get(
        admin,
        &format!("/api/v1/users/1001/games?limit=1&after={cursor}"),
    )
    .await;
    assert!(rest["games"].as_array().unwrap().is_empty() && rest.get("next").is_none());

    let (status, loser) = get(admin, &format!("/api/v1/users/{white_id}/rating/blitz")).await;
    assert_eq!(status, 200, "{loser}");
    let (_, winner) = get(admin, &format!("/api/v1/users/{black_id}/rating/3")).await;
    assert!(winner["rating"].as_i64() > loser["rating"].as_i64());
    assert_eq!(winner["games"], 1);
    let (status, none) = get(admin, "/api/v1/users/1001/rating/bullet").await;
    assert_eq!((status, &none["code"]), (404, &json!("not-found")));

    // Every parameter is validated.
    for path in [
        "/api/v1/games/short",
        "/api/v1/games/0000000!",
        "/api/v1/users/0/games",
        "/api/v1/users/1001/games?limit=0",
        "/api/v1/users/1001/games?limit=201",
        "/api/v1/users/1001/games?after=nonsense",
        "/api/v1/users/1001/games?x=1",
        "/api/v1/users/1001/rating/chess960",
        "/api/v1/feed?after_seq=-1",
        "/api/v1/feed?after_seq=1&after_seq=2",
        "/api/v1/feed?moves=0",
        "/api/v1/feed?moves=true",
        "/api/v1/feed?moves=1&moves=1",
        "/api/v1/feed?moves=",
    ] {
        let (status, body) = get(admin, path).await;
        assert_eq!(status, 400, "{path}: {body}");
        assert!(body["code"].is_string() && body["message"].is_string());
        if path.contains("moves") {
            assert_eq!(body["code"], "bad-query", "{path}");
        }
    }

    // The key is required, and only the exact key works.
    for key in [None, Some("wrong"), Some(&KEY[..KEY.len() - 1])] {
        let (status, body) = http(admin, "GET", &format!("/api/v1/games/{gid}"), key, "").await;
        assert_eq!(status, 401, "{key:?}");
        assert!(body.contains("unauthorized"));
    }
    let (status, _) = http(admin, "GET", "/healthz", None, "").await;
    assert_eq!(status, 200, "health needs no key");
    let (status, metrics) = http(admin, "GET", "/metrics", None, "").await;
    assert_eq!(status, 200);
    assert!(metrics.contains("arena_lobby_games_total 1"), "{metrics}");

    // The freed players can seek again.
    white.seek(300, 0, false).await;
    assert_eq!(white.recv_until("seek-ok").await["t"], "seek-ok");
    white.send(json!({"t": "seek-cancel"})).await;
    assert_eq!(white.recv_until("seek-end").await["d"]["why"], "cancel");
    drop((white, black));
    up.running.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_revocation_closes_the_live_socket_and_blocks_the_next_ticket_until_lifted() {
    let world = World::new();
    let dir = tempfile::tempdir().unwrap();
    let rt = server_runtime();
    let up = world.start(&rt, &db_path(&dir)).await;
    let (running, admin) = (&up.running, up.admin);
    let mut carol = world.login(running, 2001, "carol").await;
    let mut dave = world.login(running, 2002, "dave").await;

    let until = unix_ms() + 60_000;
    let body = json!({"user": "2001", "until_ms": until}).to_string();
    let (status, answer) = http(admin, "POST", "/api/v1/revoke", Some(KEY), &body).await;
    assert_eq!(status, 200, "{answer}");
    let answer: Value = serde_json::from_str(&answer).unwrap();
    assert_eq!(
        (answer["closed"].as_u64(), answer["user"].as_str()),
        (Some(1), Some("2001"))
    );
    assert_eq!(carol.close_code().await, 4403);
    // Dave is untouched; carol's next ticket is refused the same way.
    dave.send(json!({"t": "p"})).await;
    assert_eq!(dave.recv_until("n").await["t"], "n");
    let mut again = world.connect(running, 2001, "carol").await;
    assert_eq!(again.close_code().await, 4403);

    let (status, lifted) = http(admin, "DELETE", "/api/v1/revoke/2001", Some(KEY), "").await;
    assert_eq!(status, 200);
    assert!(lifted.contains("\"cleared\":true"), "{lifted}");
    let (_, twice) = http(admin, "DELETE", "/api/v1/revoke/2001", Some(KEY), "").await;
    assert!(twice.contains("\"cleared\":false"));
    world.login(running, 2001, "carol").await;

    // Bad input and a missing key change nothing.
    let in_past = json!({"user": "2002", "until_ms": 1}).to_string();
    for (body, want) in [
        ("{}".to_owned(), 400),
        (r#"{"user":2002,"until_ms":99999999999999}"#.to_owned(), 400),
        (r#"{"user":"0","until_ms":99999999999999}"#.to_owned(), 400),
        (
            r#"{"user":"2002","until_ms":99999999999999,"extra":1}"#.to_owned(),
            400,
        ),
        (in_past, 400),
        ("x".repeat(2000), 413),
    ] {
        let (status, _) = http(admin, "POST", "/api/v1/revoke", Some(KEY), &body).await;
        assert_eq!(status, want, "{body:.60}");
    }
    let (status, _) = http(admin, "POST", "/api/v1/revoke", None, &body).await;
    assert_eq!(status, 401);
    let (status, _) = http(admin, "DELETE", "/api/v1/revoke/abc", Some(KEY), "").await;
    assert_eq!(status, 400);
    dave.send(json!({"t": "p"})).await;
    dave.recv_until("n").await;
    up.running.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn bans_and_their_lifting_survive_a_restart_and_expired_bans_are_pruned() {
    let world = World::new();
    let dir = tempfile::tempdir().unwrap();
    let db = db_path(&dir);
    let revoke = |admin, user: u64, until: u64| async move {
        let body = json!({"user": user.to_string(), "until_ms": until}).to_string();
        let (status, answer) = http(admin, "POST", "/api/v1/revoke", Some(KEY), &body).await;
        assert_eq!(status, 200, "{answer}");
    };
    let first_rt = server_runtime();
    let first = world.start(&first_rt, &db).await;
    let soon = unix_ms() + 1_500;
    revoke(first.admin, 2101, u64::MAX).await;
    revoke(first.admin, 2102, unix_ms() + 600_000).await;
    revoke(first.admin, 2103, soon).await;
    revoke(first.admin, 2104, u64::MAX).await;
    let (status, lifted) = http(first.admin, "DELETE", "/api/v1/revoke/2104", Some(KEY), "").await;
    assert_eq!(status, 200);
    assert!(lifted.contains("\"cleared\":true"), "{lifted}");
    first.running.shutdown().await;
    while unix_ms() <= soon {
        tokio::time::sleep(Duration::from_millis(50)).await;
    }

    let second_rt = server_runtime();
    let second = world.start(&second_rt, &db).await;
    for user in [2101, 2102] {
        let mut socket = world.connect(&second.running, user, "banned").await;
        assert_eq!(socket.close_code().await, 4403, "{user} is still banned");
    }
    world.login(&second.running, 2103, "expired").await;
    world.login(&second.running, 2104, "lifted").await;
    let stored = second
        .running
        .reader
        .as_ref()
        .unwrap()
        .bans(0)
        .await
        .unwrap();
    assert_eq!(
        stored.iter().map(|(user, _)| *user).collect::<Vec<_>>(),
        [2101, 2102],
        "the expired ban was deleted at start"
    );
    assert_eq!(stored[0].1, i64::MAX as u64, "for good");
    let (status, _) = http(second.admin, "DELETE", "/api/v1/revoke/2101", Some(KEY), "").await;
    assert_eq!(status, 200);
    second.running.shutdown().await;

    let third_rt = server_runtime();
    let third = world.start(&third_rt, &db).await;
    world.login(&third.running, 2101, "lifted").await;
    let mut socket = world.connect(&third.running, 2102, "banned").await;
    assert_eq!(socket.close_code().await, 4403);
    third.running.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn more_stored_bans_than_the_cap_are_all_enforced_at_start() {
    let world = World::new();
    let dir = tempfile::tempdir().unwrap();
    let db = db_path(&dir);
    let first_rt = server_runtime();
    let first = world.start(&first_rt, &db).await;
    for user in [2201, 2202, 2203] {
        let body = json!({"user": user.to_string(), "until_ms": u64::MAX}).to_string();
        let (status, answer) = http(first.admin, "POST", "/api/v1/revoke", Some(KEY), &body).await;
        assert_eq!(status, 200, "{answer}");
    }
    first.running.shutdown().await;

    let second_rt = server_runtime();
    let second = world
        .start_with(&second_rt, &db, |c| c.auth.revocation_cap = 2)
        .await;
    for user in [2201, 2202, 2203] {
        let mut socket = world.connect(&second.running, user, "banned").await;
        assert_eq!(socket.close_code().await, 4403, "{user} is still banned");
    }
    let metrics = second.running.store_metrics.as_ref().unwrap();
    assert_eq!(
        metrics
            .start_bans_over_cap
            .load(std::sync::atomic::Ordering::Relaxed),
        1
    );
    let (_, text) = http(second.admin, "GET", "/metrics", None, "").await;
    assert!(text.contains("arena_start_bans_over_cap 1"), "{text}");
    // A new user is refused while over the cap; replacing a stored ban still works.
    let body = json!({"user": "2204", "until_ms": u64::MAX}).to_string();
    let (status, answer) = http(second.admin, "POST", "/api/v1/revoke", Some(KEY), &body).await;
    assert_eq!(status, 503, "{answer}");
    assert!(answer.contains("full"));
    let body = json!({"user": "2201", "until_ms": unix_ms() + 60_000}).to_string();
    let (status, _) = http(second.admin, "POST", "/api/v1/revoke", Some(KEY), &body).await;
    assert_eq!(status, 200);
    second.running.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_friend_challenge_link_starts_a_game_once() {
    let world = World::new();
    let dir = tempfile::tempdir().unwrap();
    let rt = server_runtime();
    let up = world.start(&rt, &db_path(&dir)).await;
    let running = &up.running;
    let mut alice = world.login(running, 3001, "alice").await;
    // A new user's rating is the ticket's hint (bob's); alice has none and starts at 1500.
    let mut bob = world.connect_with(running, 3002, "bob", Some(1800.0)).await;
    assert_eq!(bob.recv().await["t"], "hello");
    let mut eve = world.login(running, 3003, "eve").await;

    alice
        .send(json!({"t": "challenge", "d": {"t": 300, "i": 2, "rated": false, "col": "w"}}))
        .await;
    let created = alice.recv_until("challenge-created").await;
    let token = created["d"]["token"].as_str().unwrap().to_owned();
    assert_eq!(token.len(), 32);
    assert!(created["d"]["exp"].as_u64().unwrap() > unix_ms() + 25 * 60_000);

    // The creator cannot take their own link; a wrong token is nothing.
    alice
        .send(json!({"t": "challenge-accept", "d": {"token": token}}))
        .await;
    assert_eq!(alice.recv_until("err").await["d"]["c"], "no-such-challenge");
    bob.send(json!({"t": "challenge-accept", "d": {"token": "0".repeat(32)}}))
        .await;
    assert_eq!(bob.recv_until("err").await["d"]["c"], "no-such-challenge");

    bob.send(json!({"t": "challenge-accept", "d": {"token": token}}))
        .await;
    let start_alice = alice.recv_until("start").await;
    let start_bob = bob.recv_until("start").await;
    assert_eq!(start_alice["d"]["col"], "w");
    assert_eq!(start_bob["d"]["col"], "b");
    assert_eq!(start_alice["d"]["g"], start_bob["d"]["g"]);
    let gid = start_alice["d"]["g"].as_str().unwrap();
    bob.send(json!({"t": "sub", "d": {"k": "game", "id": gid}}))
        .await;
    let full = bob.recv_until("full").await;
    assert_eq!(full["d"]["rated"], false);
    assert_eq!(
        (full["d"]["w"]["r"].as_i64(), full["d"]["b"]["r"].as_i64()),
        (Some(1500), Some(1800)),
        "the hint seeds a new user: {full}"
    );
    assert_eq!(
        (
            full["d"]["c"]["init"].as_u64(),
            full["d"]["c"]["inc"].as_u64()
        ),
        (Some(30_000), Some(200))
    );

    // The link is spent.
    eve.send(json!({"t": "challenge-accept", "d": {"token": token}}))
        .await;
    assert_eq!(eve.recv_until("err").await["d"]["c"], "no-such-challenge");
    // Bad time controls are the lobby's answer, not a closed socket.
    eve.seek(5, 0, false).await;
    assert_eq!(eve.recv_until("err").await["d"]["c"], "bad-time-control");
    eve.seek(300, 0, false).await;
    eve.recv_until("seek-ok").await;

    // The archive keeps the game's origin: a challenge, which the season ladder excludes.
    alice.send(json!({"t": "abort", "d": {"g": gid}})).await;
    assert_eq!(alice.recv_until("end").await["d"]["st"], "aborted");
    let game = archived(running, gid).await;
    assert_eq!(game.summary.header.flags, FLAG_CHALLENGE);
    drop((alice, bob, eve));
    up.running.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn recovered_players_hold_their_game_in_the_lobby_after_a_crash() {
    let world = World::new();
    let dir = tempfile::tempdir().unwrap();
    let db = db_path(&dir);
    let rt = server_runtime();
    let first = world.start(&rt, &db).await;
    let mut alice = world.login(&first.running, 4001, "alice").await;
    let mut bob = world.login(&first.running, 4002, "bob").await;
    let (gid, alice_white) = paired(&mut alice, &mut bob, 600, 0, false).await;
    let (mut white, mut black) = if alice_white {
        (alice, bob)
    } else {
        (bob, alice)
    };
    for (ply, uci) in MATE[..2].iter().enumerate() {
        let mover = if ply % 2 == 0 { &mut white } else { &mut black };
        mover.play(&gid, uci).await;
        white.recv_until("move").await;
        black.recv_until("move").await;
    }
    // Wait for the moves to be durable, then kill the server.
    eventually("durable", || {
        first.running.server.shards.iter().all(|s| {
            let j = &s.shared.journal;
            j.pending_since().0 == 0 && j.committed() >= j.taken()
        })
    })
    .await;
    drop((white, black));
    crash(rt, first).await;

    let rt = server_runtime();
    let second = world.start(&rt, &db).await;
    let running = &second.running;
    // The index was filled before the listener opened.
    assert!(running.live.contains(4001) && running.live.contains(4002));
    assert_eq!(running.live.games(), 1);
    let mut alice = world.connect(running, 4001, "alice").await;
    let hello = alice.recv().await;
    assert_eq!(hello["d"]["g"], gid.as_str(), "hello names the live game");
    alice.seek(300, 0, false).await;
    assert_eq!(alice.recv_until("err").await["d"]["c"], "already-playing");
    // Someone without a game is served, and draining or shedding refuses new seeks at once.
    let mut carol = world.login(running, 4003, "carol").await;
    carol.seek(300, 0, false).await;
    carol.recv_until("seek-ok").await;
    running.server.ctx.admission.set_draining(true);
    carol.seek(60, 0, false).await;
    assert_eq!(carol.recv_until("err").await["d"]["c"], "busy");
    running.server.ctx.admission.set_draining(false);
    let (_, live) = get(second.admin, "/api/v1/live").await;
    assert_eq!(
        (live["games"].as_u64(), live["seeks"].as_u64()),
        (Some(1), Some(1))
    );
    drop((alice, carol));
    second.running.shutdown().await;
}

/// Plays fool's mate in `gid` and waits for both `end` frames.
async fn play_mate(white: &mut Client, black: &mut Client, gid: &str) {
    for (ply, uci) in MATE.into_iter().enumerate() {
        let mover = if ply % 2 == 0 {
            &mut *white
        } else {
            &mut *black
        };
        mover.play(gid, uci).await;
        white.recv_until("move").await;
        black.recv_until("move").await;
    }
    white.recv_until("end").await;
    black.recv_until("end").await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_live_games_listing_follows_a_game_from_its_start_to_its_end() {
    let world = World::new();
    let dir = tempfile::tempdir().unwrap();
    let rt = server_runtime();
    let up = world.start(&rt, &db_path(&dir)).await;
    let (running, admin) = (&up.running, up.admin);

    let (status, _) = http(admin, "GET", "/api/v1/live/games", None, "").await;
    assert_eq!(status, 401);
    for (path, code) in [
        ("limit=0", "bad-limit"),
        ("limit=201", "bad-limit"),
        ("limit=x", "bad-limit"),
        ("after=zz", "bad-cursor"),
        ("after=", "bad-cursor"),
        ("max=1", "bad-query"),
    ] {
        let (status, body) = get(admin, &format!("/api/v1/live/games?{path}")).await;
        assert_eq!((status, &body["code"]), (400, &json!(code)), "{path}");
    }
    let (status, body) = get(admin, "/api/v1/live/games").await;
    assert_eq!(
        (status, &body["games"], &body["next"]),
        (200, &json!([]), &Value::Null)
    );

    let mut alice = world.login(running, 1001, "alice").await;
    let mut bob = world.login(running, 1002, "bob").await;
    let (gid, alice_white) = paired(&mut alice, &mut bob, 180, 0, true).await;
    let listed = || async {
        let deadline = tokio::time::Instant::now() + WAIT;
        loop {
            let (_, body) = get(admin, "/api/v1/live/games?limit=5").await;
            let found = body["games"]
                .as_array()
                .unwrap()
                .iter()
                .find(|g| g["id"] == gid.as_str())
                .cloned();
            if let Some(game) = found {
                return (Some(game), body);
            }
            if tokio::time::Instant::now() >= deadline {
                return (None, body);
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    };
    let (game, body) = listed().await;
    let game = game.unwrap_or_else(|| panic!("the game is listed: {body}"));
    let (w, b) = if alice_white {
        ("1001", "1002")
    } else {
        ("1002", "1001")
    };
    assert_eq!(
        (
            game["w"].as_str(),
            game["b"].as_str(),
            game["init"].as_u64()
        ),
        (Some(w), Some(b), Some(18_000))
    );
    assert_eq!(
        (&game["rated"], &game["ply"], &body["next"]),
        (&json!(true), &json!(0), &Value::Null)
    );
    assert!(game["last_move_age_ms"].as_u64().is_some());
    let (status, head, _) = http_full(admin, "GET", "/api/v1/live/games", Some(KEY), "").await;
    assert_eq!(status, 200);
    assert!(
        head.to_ascii_lowercase()
            .contains("cache-control: max-age=1"),
        "{head}"
    );
    let (_, one) = get(admin, "/api/v1/live/games?limit=1").await;
    assert_eq!(one["next"], gid.as_str(), "a full page names its last id");
    let (_, rest) = get(admin, &format!("/api/v1/live/games?after={gid}")).await;
    assert_eq!(rest["games"], json!([]));

    let (mut white, mut black) = if alice_white {
        (alice, bob)
    } else {
        (bob, alice)
    };
    play_mate(&mut white, &mut black, &gid).await;
    let deadline = tokio::time::Instant::now() + WAIT;
    loop {
        let (_, body) = get(admin, "/api/v1/live/games").await;
        if body["games"].as_array().unwrap().is_empty() {
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "the game never left the listing"
        );
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_rematch_swaps_the_colours_once_both_players_agree() {
    let world = World::new();
    let dir = tempfile::tempdir().unwrap();
    let rt = server_runtime();
    let up = world.start(&rt, &db_path(&dir)).await;
    let running = &up.running;
    let mut alice = world.login(running, 1001, "alice").await;
    let mut bob = world.login(running, 1002, "bob").await;
    let (gid, alice_white) = paired(&mut alice, &mut bob, 180, 0, true).await;
    let (mut white, mut black) = if alice_white {
        (alice, bob)
    } else {
        (bob, alice)
    };

    // Nothing to repeat while the game runs, or for a game nobody played.
    for game in [gid.as_str(), "0000000z"] {
        white
            .send(json!({"t": "rematch-offer", "d": {"g": game}}))
            .await;
        assert_eq!(white.recv_until("err").await["d"]["c"], "no-rematch");
    }
    play_mate(&mut white, &mut black, &gid).await;

    // The loser (black) offers; both are told; the winner declines once, then accepts a new offer.
    black
        .send(json!({"t": "rematch-offer", "d": {"g": gid}}))
        .await;
    for client in [&mut white, &mut black] {
        let frame = client.recv_until("rematch").await;
        assert_eq!(
            (&frame["d"]["g"], &frame["d"]["by"], &frame["d"]["on"]),
            (&json!(gid), &json!("b"), &json!(true))
        );
        assert!(frame["d"]["exp"].as_u64().is_some());
    }
    white
        .send(json!({"t": "rematch-decline", "d": {"g": gid}}))
        .await;
    for client in [&mut white, &mut black] {
        let frame = client.recv_until("rematch").await;
        assert_eq!(
            (&frame["d"]["on"], &frame["d"]["why"]),
            (&json!(false), &json!("decline"))
        );
    }
    black
        .send(json!({"t": "rematch-offer", "d": {"g": gid}}))
        .await;
    assert_eq!(black.recv_until("err").await["d"]["c"], "cooldown");
    white
        .send(json!({"t": "rematch-offer", "d": {"g": gid}}))
        .await;
    for client in [&mut white, &mut black] {
        let frame = client.recv_until("rematch").await;
        assert_eq!(
            (&frame["d"]["by"], &frame["d"]["on"]),
            (&json!("w"), &json!(true))
        );
    }
    black
        .send(json!({"t": "rematch-accept", "d": {"g": gid}}))
        .await;
    let start_white = white.recv_until("start").await;
    let start_black = black.recv_until("start").await;
    assert_ne!(start_white["d"]["g"], gid.as_str());
    assert_eq!(start_white["d"]["g"], start_black["d"]["g"]);
    assert_eq!(
        (&start_white["d"]["col"], &start_black["d"]["col"]),
        (&json!("b"), &json!("w")),
        "the colours are swapped"
    );
    assert!(running.live.contains(1001) && running.live.contains(1002));
    // A second accept finds the slot used up.
    black
        .send(json!({"t": "rematch-accept", "d": {"g": gid}}))
        .await;
    assert_eq!(black.recv_until("err").await["d"]["c"], "no-rematch");

    // The archive marks the rematch, not the pool game, and keeps the ticket names.
    let rematch = start_white["d"]["g"].as_str().unwrap();
    white.send(json!({"t": "abort", "d": {"g": rematch}})).await;
    assert_eq!(white.recv_until("end").await["d"]["st"], "aborted");
    assert_eq!(
        archived(running, rematch).await.summary.header.flags,
        FLAG_REMATCH
    );
    assert_eq!(archived(running, &gid).await.summary.header.flags, 0);
    let names = running
        .reader
        .as_ref()
        .unwrap()
        .names(&[1001, 1002])
        .await
        .unwrap();
    assert_eq!(
        (names[&1001].as_str(), names[&1002].as_str()),
        ("alice", "bob")
    );
}

/// The archived game `gid`, once its commit lands.
async fn archived(running: &Running, gid: &str) -> ArchivedGame {
    let reader = running.reader.as_ref().unwrap();
    let id = GameId::parse(gid).unwrap().get();
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    loop {
        if let Some(game) = reader.game(id).await.unwrap() {
            return game;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "{gid} never archived"
        );
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}

/// D-60: a rated pool never pairs two sockets of one network (every client here is on
/// 127.0.0.1) while `lobby.same_network_rated` is on; a casual pool does.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn rated_seeks_from_one_network_wait_and_casual_ones_pair() {
    let world = World::new();
    let dir = tempfile::tempdir().unwrap();
    let rt = server_runtime();
    let up = world
        .start_with(&rt, &db_path(&dir), |c| c.lobby.same_network_rated = true)
        .await;
    let running = &up.running;
    let mut alice = world.login(running, 1001, "alice").await;
    let mut bob = world.login(running, 1002, "bob").await;
    for client in [&mut alice, &mut bob] {
        client.seek(180, 0, true).await;
        client.recv_until("seek-ok").await;
    }
    // Six waves.
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(running.live.games(), 0, "one network: no rated pair");
    let (gid, _) = paired(&mut alice, &mut bob, 300, 0, false).await;
    assert_eq!(
        running.live.game_of(1001),
        Some(GameId::parse(&gid).unwrap().get())
    );
    drop((alice, bob));
    up.running.shutdown().await;
}

/// D-60: two tickets with the same device hash (`dh`) are never paired in a rated pool, even
/// with the network rule off; another device pairs with either.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn rated_seeks_from_one_device_wait() {
    let world = World::new();
    let dir = tempfile::tempdir().unwrap();
    let rt = server_runtime();
    let up = world.start(&rt, &db_path(&dir)).await;
    let running = &up.running;
    let mut carol = world.login_on_device(running, 3001, "carol", "dev-a").await;
    let mut dave = world.login_on_device(running, 3002, "dave", "dev-a").await;
    for client in [&mut carol, &mut dave] {
        client.seek(180, 0, true).await;
        client.recv_until("seek-ok").await;
    }
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(running.live.games(), 0, "one device: no rated pair");
    let mut erin = world.login_on_device(running, 3003, "erin", "dev-b").await;
    erin.seek(180, 0, true).await;
    erin.recv_until("start").await;
    assert!(running.live.contains(3003));
    assert!(running.live.contains(3001) != running.live.contains(3002));
    drop((carol, dave, erin));
    up.running.shutdown().await;
}

/// D-59: players are freed by the commit of their game's `End`, the same commit that releases
/// the `end` frame, so a player who has read `end` is free and can seek at once. Measures the
/// time from the command that ends a game to its `end` frame, which bounds the freeing.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn players_are_free_by_the_time_they_read_end() {
    let world = World::new();
    let dir = tempfile::tempdir().unwrap();
    let rt = server_runtime();
    let up = world.start(&rt, &db_path(&dir)).await;
    let running = &up.running;
    let mut samples = Vec::new();
    for k in 0..10u64 {
        let (a_id, b_id) = (5001 + 2 * k, 5002 + 2 * k);
        let mut a = world.login(running, a_id, "a").await;
        let mut b = world.login(running, b_id, "b").await;
        let (gid, _) = paired(&mut a, &mut b, 180, 0, false).await;
        let started = Instant::now();
        a.send(json!({"t": "abort", "d": {"g": gid}})).await;
        assert_eq!(a.recv_until("end").await["d"]["st"], "aborted");
        samples.push(started.elapsed());
        assert!(!running.live.contains(a_id) && !running.live.contains(b_id));
        a.seek(600, 0, false).await;
        let answer = loop {
            let frame = a.recv().await;
            if frame["t"] == "seek-ok" || frame["t"] == "err" {
                break frame;
            }
        };
        assert_eq!(answer["t"], "seek-ok", "{answer}");
        a.send(json!({"t": "seek-cancel"})).await;
        a.recv_until("seek-end").await;
    }
    samples.sort_unstable();
    eprintln!(
        "abort to end (players free): min {:?}, p50 {:?}, max {:?}",
        samples[0], samples[5], samples[9]
    );
    assert!(samples[9] < Duration::from_secs(1), "{samples:?}");
    up.running.shutdown().await;
}

/// D-56, D-58: a rated friend challenge and a rated rematch are archived with their origin bit
/// and the season fold skips both (`Skip::Origin`); a rated pool game of the same kind counts.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn rated_challenges_and_rematches_never_count_for_a_season() {
    let world = World::new();
    let dir = tempfile::tempdir().unwrap();
    let rt = server_runtime();
    let up = world.start(&rt, &db_path(&dir)).await;
    let running = &up.running;
    let mut alice = world.login(running, 6001, "alice").await;
    let mut bob = world.login(running, 6002, "bob").await;

    alice
        .send(json!({"t": "challenge", "d": {"t": 180, "i": 0, "rated": true, "col": "w"}}))
        .await;
    let created = alice.recv_until("challenge-created").await;
    let token = created["d"]["token"].as_str().unwrap().to_owned();
    bob.send(json!({"t": "challenge-accept", "d": {"token": token}}))
        .await;
    let challenge = alice.recv_until("start").await["d"]["g"]
        .as_str()
        .unwrap()
        .to_owned();
    bob.recv_until("start").await;
    play_mate(&mut alice, &mut bob, &challenge).await;

    alice
        .send(json!({"t": "rematch-offer", "d": {"g": challenge}}))
        .await;
    bob.recv_until("rematch").await;
    bob.send(json!({"t": "rematch-accept", "d": {"g": challenge}}))
        .await;
    let rematch = bob.recv_until("start").await["d"]["g"]
        .as_str()
        .unwrap()
        .to_owned();
    alice.recv_until("start").await;
    play_mate(&mut bob, &mut alice, &rematch).await;

    let mut carol = world.login(running, 6003, "carol").await;
    let mut dave = world.login(running, 6004, "dave").await;
    let (pool, carol_white) = paired(&mut carol, &mut dave, 180, 0, true).await;
    if carol_white {
        play_mate(&mut carol, &mut dave, &pool).await;
    } else {
        play_mate(&mut dave, &mut carol, &pool).await;
    }

    let id = |gid: &str| GameId::parse(gid).unwrap().get();
    for gid in [&challenge, &rematch, &pool] {
        archived(running, gid).await;
    }
    let rows = running
        .reader
        .as_ref()
        .unwrap()
        .season_rows(0, 100)
        .await
        .unwrap();
    let mut season = SeasonState::new(SeasonRules {
        id: "s".into(),
        name: "s".into(),
        perf: Perf::Blitz.code(),
        start_ms: 0,
        end_ms: u64::MAX,
        min_games: 1,
        min_opponents: 1,
        max_rd: 500,
        active_days: 30,
        pair_day_cap: 10,
        min_plies: 4,
        day_offset_ms: 0,
        sessions: Vec::new(),
        time_control: None,
        exclude: BTreeSet::new(),
        void: Vec::new(),
    });
    let mut seen = HashMap::new();
    for row in &rows {
        assert!(row.rated);
        seen.insert(row.game_id, (row.flags, season.apply(row)));
    }
    assert_eq!(
        seen[&id(&challenge)],
        (FLAG_CHALLENGE, Applied::Skipped(Skip::Origin))
    );
    assert_eq!(
        seen[&id(&rematch)],
        (FLAG_REMATCH, Applied::Skipped(Skip::Origin))
    );
    assert_eq!(seen[&id(&pool)], (0, Applied::Counted));
    drop((alice, bob, carol, dave));
    up.running.shutdown().await;
}
