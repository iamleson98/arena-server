//! End to end on the TLS listener: guest sockets on `/watch` (D-52), the viewer (D-55), the
//! public API's limits (D-54) and the HTTP rules of the listener (paths, methods, keep-alive,
//! request-head size), against a real server with the in-memory journal.

use std::sync::Arc;
use std::time::Duration;

use arena_core::codec::CreateRec;
use arena_core::ids::GameId;
use arena_server::admission::Refusal;
use arena_server::auth::{Auth, Keyring, ResumeKeys, TicketSigner, TicketSpec};
use arena_server::config::Config;
use arena_server::conn::{NoLiveGames, unix_ms};
use arena_server::journal_double::commit_all;
use arena_server::metrics::get;
use arena_server::registry::NoticeHandler;
use arena_server::serve::MAX_REQUESTS;
use arena_server::server::Server;
use arena_server::shard::{CreateGame, Input, PlayerInit};
use arena_server::tls::{TlsState, server_config};
use futures_util::{SinkExt, StreamExt};
use rustls::RootCertStore;
use rustls::crypto::aws_lc_rs;
use rustls::pki_types::{PrivateKeyDer, ServerName};
use serde_json::{Value, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::time::timeout;
use tokio_rustls::TlsConnector;
use tokio_rustls::client::TlsStream;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::{Error as WsError, Message};
use tokio_tungstenite::{WebSocketStream, client_async};

const WAIT: Duration = Duration::from_secs(8);

struct Harness {
    server: Option<Server>,
    signer: TicketSigner,
    connector: TlsConnector,
}

impl Harness {
    async fn start(tweak: impl FnOnce(&mut Config)) -> Self {
        let mut config = Config::default();
        config.shards.count = 4;
        config.shards.queue = 256;
        config.limits.registry_shards = 4;
        config.limits.shutdown_grace_ms = 200;
        config.limits.per_ip_sockets = 1000;
        config.limits.max_sockets = 10_000;
        config.limits.new_conn_per_s = 10_000;
        config.limits.new_conn_burst = 10_000;
        config.public.rate_per_s = 10_000;
        config.public.rate_burst = 10_000;
        config.public.global_rate_per_s = 10_000;
        tweak(&mut config);
        config.validate().unwrap();

        let (signer, public) = TicketSigner::generate("portal-1").unwrap();
        let mut keyring = Keyring::new();
        keyring.insert("portal-1", &public).unwrap();
        let auth = Arc::new(Auth::new(
            keyring,
            ResumeKeys::new(vec![9; 32], None).unwrap(),
            unix_ms(),
            &config.auth,
        ));
        let cert = rcgen::generate_simple_self_signed(vec!["localhost".to_owned()]).unwrap();
        let key = PrivateKeyDer::try_from(cert.signing_key.serialize_der()).unwrap();
        let tls = Arc::new(TlsState::new(
            server_config(vec![cert.cert.der().clone()], key, true).unwrap(),
        ));
        let mut roots = RootCertStore::empty();
        roots.add(cert.cert.der().clone()).unwrap();
        let client =
            rustls::ClientConfig::builder_with_provider(Arc::new(aws_lc_rs::default_provider()))
                .with_safe_default_protocol_versions()
                .unwrap()
                .with_root_certificates(roots)
                .with_no_client_auth();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let notices: NoticeHandler = Arc::new(|_| {});
        let server =
            Server::start_with(&config, auth, tls, listener, notices, Arc::new(NoLiveGames))
                .unwrap();
        Self {
            server: Some(server),
            signer,
            connector: TlsConnector::from(Arc::new(client)),
        }
    }

    fn server(&self) -> &Server {
        self.server.as_ref().expect("server running")
    }

    async fn tls(&self) -> TlsStream<TcpStream> {
        let tcp = TcpStream::connect(self.server().local_addr())
            .await
            .unwrap();
        self.connector
            .connect(ServerName::try_from("localhost").unwrap(), tcp)
            .await
            .unwrap()
    }

    async fn socket(&self, path: &str) -> Result<Client, WsError> {
        let request = format!(
            "wss://localhost:{}{path}",
            self.server().local_addr().port()
        )
        .into_client_request()
        .unwrap();
        let (ws, _) = client_async(request, self.tls().await).await?;
        Ok(Client { ws })
    }

    /// A guest socket that has received its `hello`.
    async fn guest(&self) -> Client {
        let mut client = self.socket("/watch").await.unwrap();
        let hello = client.recv().await;
        assert_eq!(hello["t"], "hello", "{hello}");
        client
    }

    async fn player(&self, user: u64) -> Client {
        let mut client = self.socket("/ws").await.unwrap();
        let ticket = self.signer.sign(&TicketSpec::new(user, "p", unix_ms()));
        client
            .send(json!({"t": "auth", "d": {"ticket": ticket}}))
            .await;
        assert_eq!(client.recv().await["t"], "hello");
        client
    }

    /// The status of a guest upgrade refused before the upgrade.
    async fn refused_guest(&self) -> u16 {
        match self.socket("/watch").await {
            Err(WsError::Http(response)) => {
                assert!(response.headers().contains_key("retry-after"));
                response.status().as_u16()
            }
            Err(other) => panic!("expected an HTTP refusal, got {other:?}"),
            Ok(_) => panic!("expected a refusal, the guest was admitted"),
        }
    }

    /// Creates a rated game between two users without sockets and commits it.
    async fn rated_game(&self, game_id: u64) {
        let player = |name: &str| PlayerInit {
            name: name.into(),
            rating: 1500,
            conn: None,
        };
        let create = Input::CreateGame(Box::new(CreateGame {
            header: CreateRec {
                game_id,
                white: game_id * 2,
                black: game_id * 2 + 1,
                initial_cs: 18_000,
                increment_cs: 0,
                rated: true,
                perf: 3,
                start_ms: unix_ms(),
                flags: 0,
                source_id: 0,
            },
            white: player("w"),
            black: player("b"),
        }));
        let server = self.server();
        server.shard_for(game_id).tx.send(create).await.unwrap();
        let deadline = tokio::time::Instant::now() + WAIT;
        while commit_all(&server.journals()) == 0 {
            assert!(
                tokio::time::Instant::now() < deadline,
                "no record to commit"
            );
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    }

    /// Sends one raw HTTP request on a fresh connection and reads the answer to the end.
    async fn http(&self, request: &str) -> Answer {
        let mut tls = self.tls().await;
        tls.write_all(request.as_bytes()).await.unwrap();
        let mut raw = Vec::new();
        let _ = timeout(WAIT, tls.read_to_end(&mut raw))
            .await
            .expect("closed");
        Answer::parse(&raw).expect("an HTTP answer")
    }

    /// Sends one raw HTTP request on a fresh connection and reads its answer, leaving the
    /// connection open (keep-alive).
    async fn keep_alive(&self, path: &str) -> (TlsStream<TcpStream>, Answer) {
        let mut tls = self.tls().await;
        tls.write_all(format!("GET {path} HTTP/1.1\r\nHost: localhost\r\n\r\n").as_bytes())
            .await
            .unwrap();
        let mut raw = Vec::new();
        loop {
            if let Some(answer) = Answer::parse(&raw) {
                return (tls, answer);
            }
            let mut buf = [0u8; 4096];
            let read = timeout(WAIT, tls.read(&mut buf)).await.unwrap().unwrap();
            assert!(read > 0, "closed before the answer");
            raw.extend_from_slice(&buf[..read]);
        }
    }

    async fn wait_until(&self, what: &str, ready: impl Fn(&Server) -> bool) {
        let deadline = tokio::time::Instant::now() + WAIT;
        while !ready(self.server()) {
            assert!(tokio::time::Instant::now() < deadline, "timed out: {what}");
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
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
            match timeout(WAIT, self.ws.next()).await.expect("a frame") {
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

    async fn closed(&mut self) -> Option<u16> {
        loop {
            match timeout(WAIT, self.ws.next()).await.expect("closes") {
                Some(Ok(Message::Close(Some(frame)))) => return Some(u16::from(frame.code)),
                Some(Ok(Message::Text(_) | Message::Ping(_) | Message::Pong(_))) => {}
                _ => return None,
            }
        }
    }
}

/// A parsed HTTP/1.1 answer.
struct Answer {
    status: u16,
    head: String,
    body: Vec<u8>,
}

impl Answer {
    /// The first answer in `raw`; `None` if the head is incomplete.
    fn parse(raw: &[u8]) -> Option<Self> {
        let end = raw.windows(4).position(|w| w == b"\r\n\r\n")?;
        let head = String::from_utf8_lossy(&raw[..end]).to_ascii_lowercase();
        let status = head.split(' ').nth(1)?.parse().ok()?;
        let length = head
            .lines()
            .find_map(|l| l.strip_prefix("content-length: "))
            .and_then(|v| v.trim().parse::<usize>().ok())
            .unwrap_or(0);
        let body = raw.get(end + 4..end + 4 + length)?.to_vec();
        Some(Self { status, head, body })
    }

    fn header(&self, name: &str) -> Option<&str> {
        self.head
            .lines()
            .find_map(|l| l.strip_prefix(&format!("{name}: ")))
    }

    fn json(&self) -> Value {
        serde_json::from_slice(&self.body).unwrap()
    }

    fn len(&self) -> usize {
        self.head.len() + 4 + self.body.len()
    }
}

fn gid(game_id: u64) -> String {
    GameId::new(game_id).unwrap().to_base62()
}

fn get_request(path: &str) -> String {
    format!("GET {path} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n")
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_guest_gets_hello_at_once_and_may_ping() {
    let h = Harness::start(|_| {}).await;
    let mut guest = h.socket("/watch").await.unwrap();
    let hello = guest.recv().await;
    assert_eq!(hello["d"]["v"], 1);
    assert_eq!(hello["d"]["guest"], true);
    assert!(hello["d"]["ts"].as_u64().unwrap() > 1_700_000_000_000);
    assert_eq!(
        (hello["d"]["hb"].clone(), hello["d"]["idle"].clone()),
        (json!(10_000), json!(30_000))
    );
    for absent in ["u", "name", "resume", "g"] {
        assert!(hello["d"].get(absent).is_none(), "{absent}");
    }
    guest.send(json!({"t": "p"})).await;
    assert_eq!(guest.recv().await["t"], "n");
    let m = &h.server().ctx.metrics;
    assert_eq!((get(&m.guest_sockets), get(&m.sockets)), (1, 0));
    assert_eq!(h.server().ctx.admission.guests(), 1);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_guest_sending_a_player_command_is_closed_with_4400() {
    let h = Harness::start(|_| {}).await;
    let g = gid(42);
    for frame in [
        json!({"t": "move", "d": {"g": g, "u": "e2e4"}}),
        json!({"t": "seek", "d": {"t": 300, "i": 3, "rated": true}}),
        json!({"t": "challenge", "d": {"t": 300, "i": 3, "rated": false}}),
        json!({"t": "resign", "d": {"g": g}}),
    ] {
        let mut guest = h.guest().await;
        // An unknown type is ignored, as for players.
        guest.send(json!({"t": "nonsense", "d": {}})).await;
        guest.send(frame.clone()).await;
        assert_eq!(guest.closed().await, Some(4400), "{frame}");
    }
    h.wait_until("every guest gone", |s| s.ctx.admission.guests() == 0)
        .await;

    // `auth` is not a guest command: like any unknown type it is ignored, the socket stays a guest.
    let mut guest = h.guest().await;
    let ticket = h.signer.sign(&TicketSpec::new(7, "p", unix_ms()));
    guest
        .send(json!({"t": "auth", "d": {"ticket": ticket}}))
        .await;
    guest.send(json!({"t": "p"})).await;
    assert_eq!(guest.recv().await["t"], "n");
    let m = &h.server().ctx.metrics;
    assert_eq!((get(&m.guest_sockets), get(&m.sockets)), (1, 0));
    assert!(h.server().ctx.registry.newest_conn(7).is_none());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_guest_watches_at_most_four_rated_games() {
    let h = Harness::start(|_| {}).await;
    for id in 1..=5 {
        h.rated_game(id).await;
    }
    let mut guest = h.guest().await;
    for id in 1..=4 {
        guest
            .send(json!({"t": "sub", "d": {"k": "game", "id": gid(id)}}))
            .await;
        let full = guest.recv_until("full").await;
        assert_eq!(full["d"]["g"], gid(id));
    }
    guest
        .send(json!({"t": "sub", "d": {"k": "game", "id": gid(5)}}))
        .await;
    let err = guest.recv_until("err").await;
    assert_eq!(
        (err["d"]["c"].clone(), err["d"]["g"].clone()),
        (json!("capacity"), json!(gid(5)))
    );
    guest
        .send(json!({"t": "unsub", "d": {"k": "game", "id": gid(1)}}))
        .await;
    guest
        .send(json!({"t": "sub", "d": {"k": "game", "id": gid(5)}}))
        .await;
    assert_eq!(
        guest.recv_until("full").await["d"]["g"],
        gid(5),
        "a slot came free"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_thirty_third_guest_of_an_address_is_refused_before_the_upgrade() {
    let h = Harness::start(|c| c.spectate.guest_per_ip = 32).await;
    let mut guests = Vec::new();
    for _ in 0..32 {
        guests.push(h.guest().await);
    }
    assert_eq!(h.refused_guest().await, 503);
    let refused = &h.server().ctx.metrics.refused_total[Refusal::GuestPerIp.index()];
    assert_eq!(get(refused), 1);
    drop(guests.pop());
    h.wait_until("a guest left", |s| s.ctx.admission.guests() == 31)
        .await;
    h.guest().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_guest_total_is_capped() {
    let h = Harness::start(|c| c.spectate.max_guest_sockets = 3).await;
    let _guests = [h.guest().await, h.guest().await, h.guest().await];
    assert_eq!(h.refused_guest().await, 503);
    let refused = &h.server().ctx.metrics.refused_total[Refusal::GuestCap.index()];
    assert_eq!(get(refused), 1);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn guests_and_browsers_at_their_caps_leave_the_players_their_sockets() {
    // The smallest valid split: 4 guests + 2 browsers + 4 handshakes = 10 sockets.
    let h = Harness::start(|c| {
        c.limits.max_sockets = 10;
        c.limits.handshake_concurrency = 4;
        c.spectate.max_guest_sockets = 4;
        c.public.max_http_conns = 2;
    })
    .await;
    let mut guests = Vec::new();
    for _ in 0..4 {
        guests.push(h.guest().await);
    }
    let mut browsers = Vec::new();
    for _ in 0..2 {
        let (tls, answer) = h.keep_alive("/pub/v1/seasons").await;
        assert_eq!((answer.status, answer.header("connection")), (200, None));
        browsers.push(tls);
    }
    for _ in 0..3 {
        assert_eq!(
            h.refused_guest().await,
            503,
            "a crowd of guests beyond the cap"
        );
        let refused = h.http(&get_request("/pub/v1/live")).await;
        assert_eq!(
            (refused.status, refused.header("retry-after")),
            (503, Some("30")),
            "a crowd of browsers beyond the cap"
        );
    }
    let metrics = &h.server().ctx.metrics;
    assert_eq!(get(&metrics.refused_total[Refusal::HttpCap.index()]), 3);
    h.wait_until("refused connections are gone", |s| {
        s.ctx.admission.open() == 6
    })
    .await;
    assert_eq!(h.server().ctx.admission.http_conns(), 2);
    let mut players = Vec::new();
    for user in 1..=4 {
        players.push(h.player(user).await);
    }
    assert_eq!(h.server().ctx.admission.open(), 10);
    assert_eq!(get(&metrics.sockets), 4);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_browser_counts_against_the_http_cap_until_it_closes_or_upgrades() {
    let h = Harness::start(|c| c.public.max_http_conns = 1).await;
    let admission = &h.server().ctx.admission;
    let (tls, answer) = h.keep_alive("/pub/v1/seasons").await;
    assert_eq!(answer.status, 200);
    assert_eq!(admission.http_conns(), 1);
    assert_eq!(h.http(&get_request("/")).await.status, 503, "at the cap");
    // The same connection upgrades to a guest socket: its HTTP slot comes free.
    let request = format!("wss://localhost:{}/watch", h.server().local_addr().port())
        .into_client_request()
        .unwrap();
    let (ws, _) = client_async(request, tls).await.unwrap();
    let mut guest = Client { ws };
    assert_eq!(guest.recv().await["t"], "hello");
    assert_eq!((admission.http_conns(), admission.guests()), (0, 1));
    let (tls, answer) = h.keep_alive("/").await;
    assert_eq!(answer.status, 200);
    assert_eq!(admission.http_conns(), 1);
    drop(tls);
    h.wait_until("the browser left", |s| s.ctx.admission.http_conns() == 0)
        .await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_refused_upgrade_closes_the_connection_and_frees_the_handshake_budget() {
    let h = Harness::start(|c| {
        c.auth.allowed_origins = vec!["https://chess.example".to_owned()];
        c.spectate.max_guest_sockets = 0;
    })
    .await;
    let upgrade = "Connection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n";
    for (request, status) in [
        (
            format!(
                "GET /ws HTTP/1.1\r\nHost: localhost\r\nOrigin: https://evil.example\r\n{upgrade}\r\n"
            ),
            403,
        ),
        (
            "GET /ws HTTP/1.1\r\nHost: localhost\r\n\r\n".to_owned(),
            400,
        ),
        (
            format!("POST /ws HTTP/1.1\r\nHost: localhost\r\nContent-Length: 0\r\n{upgrade}\r\n"),
            404,
        ),
        (
            "GET /watch HTTP/1.1\r\nHost: localhost\r\n\r\n".to_owned(),
            400,
        ),
        (
            format!("GET /watch HTTP/1.1\r\nHost: localhost\r\n{upgrade}\r\n"),
            503,
        ),
    ] {
        // Keep-alive requests: the server closes the connection itself.
        let answer = h.http(&request).await;
        assert_eq!(
            (answer.status, answer.header("connection")),
            (status, Some("close")),
            "{request}"
        );
        h.wait_until("the refused connection is gone", |s| {
            s.ctx.admission.open() == 0
        })
        .await;
        assert_eq!(get(&h.server().ctx.metrics.handshaking), 0);
        assert_eq!(h.server().ctx.admission.http_conns(), 0, "{request}");
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_listener_serves_the_viewer_the_public_api_and_404s_the_rest() {
    let h = Harness::start(|_| {}).await;
    let page = h.http(&get_request("/")).await;
    assert_eq!(page.status, 200);
    let csp = page.header("content-security-policy").unwrap();
    assert!(
        csp.contains("frame-ancestors 'self'") && csp.contains("script-src 'self'"),
        "{csp}"
    );
    assert_eq!(page.header("x-content-type-options"), Some("nosniff"));
    assert_eq!(page.header("referrer-policy"), Some("no-referrer"));
    assert!(String::from_utf8_lossy(&page.body).contains("<html"));

    let live = h.http(&get_request("/pub/v1/live")).await;
    assert_eq!(live.status, 200);
    assert_eq!(live.header("access-control-allow-origin"), Some("*"));
    assert_eq!(live.json()["games"], json!([]));
    let board = h.http(&get_request("/pub/v1/leaderboard/blitz")).await;
    assert_eq!(
        (board.status, board.json()["code"].clone()),
        (503, json!("warming")),
        "no store"
    );

    for path in [
        "/nope",
        "/pub/v2/live",
        "/pub/v1",
        "/ws/x",
        "/assets/../Cargo.toml",
        "/api/v1/live",
    ] {
        assert_eq!(h.http(&get_request(path)).await.status, 404, "{path}");
    }
    for (method, path) in [("POST", "/pub/v1/live"), ("PUT", "/"), ("DELETE", "/watch")] {
        let answer = h
            .http(&format!(
                "{method} {path} HTTP/1.1\r\nHost: localhost\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
            ))
            .await;
        assert_eq!(answer.status, 405, "{method} {path}");
    }
    let plain = h.http(&get_request("/watch")).await;
    assert!(
        plain.status >= 400 && plain.status < 500,
        "a /watch that does not upgrade"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_oversized_request_head_is_refused() {
    let h = Harness::start(|_| {}).await;
    let big = format!(
        "GET /pub/v1/live HTTP/1.1\r\nHost: localhost\r\nX-Pad: {}\r\nConnection: close\r\n\r\n",
        "a".repeat(10_000)
    );
    let mut tls = h.tls().await;
    let _ = tls.write_all(big.as_bytes()).await;
    let mut raw = Vec::new();
    let _ = timeout(WAIT, tls.read_to_end(&mut raw))
        .await
        .expect("closed");
    if let Some(answer) = Answer::parse(&raw) {
        assert_eq!(answer.status, 431);
    }
    assert!(get(&h.server().ctx.metrics.http_failed_total) >= 1);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_connection_serves_a_hundred_requests_then_closes_and_a_body_closes_it_at_once() {
    let h = Harness::start(|_| {}).await;
    let mut tls = h.tls().await;
    let mut raw = Vec::new();
    for n in 1..=MAX_REQUESTS {
        tls.write_all(b"GET /pub/v1/seasons HTTP/1.1\r\nHost: localhost\r\n\r\n")
            .await
            .unwrap();
        let answer = loop {
            if let Some(answer) = Answer::parse(&raw) {
                raw.drain(..answer.len());
                break answer;
            }
            let mut buf = [0u8; 4096];
            let read = timeout(WAIT, tls.read(&mut buf)).await.unwrap().unwrap();
            assert!(read > 0, "closed early at request {n}");
            raw.extend_from_slice(&buf[..read]);
        };
        assert_eq!(answer.status, 200);
        assert_eq!(
            answer.header("connection") == Some("close"),
            n == MAX_REQUESTS,
            "{n}"
        );
    }
    let mut rest = Vec::new();
    let read = timeout(WAIT, tls.read_to_end(&mut rest)).await.unwrap();
    assert!(
        read.is_err() || rest.is_empty(),
        "closed after the last answer"
    );

    let mut tls = h.tls().await;
    tls.write_all(
        b"POST /pub/v1/live HTTP/1.1\r\nHost: localhost\r\nContent-Length: 5\r\n\r\nhello",
    )
    .await
    .unwrap();
    let mut raw = Vec::new();
    let _ = timeout(WAIT, tls.read_to_end(&mut raw))
        .await
        .expect("closed");
    let answer = Answer::parse(&raw).unwrap();
    assert_eq!(
        (answer.status, answer.header("connection")),
        (405, Some("close"))
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_public_api_answers_429_per_network_and_503_overall() {
    let h = Harness::start(|c| {
        c.public.rate_per_s = 1;
        c.public.rate_burst = 3;
    })
    .await;
    for _ in 0..3 {
        assert_eq!(h.http(&get_request("/pub/v1/live")).await.status, 200);
    }
    let limited = h.http(&get_request("/pub/v1/live")).await;
    assert_eq!(
        (limited.status, limited.header("retry-after")),
        (429, Some("1"))
    );
    assert_eq!(limited.json()["code"], "rate-limited");

    let h = Harness::start(|c| c.public.global_rate_per_s = 2).await;
    for _ in 0..2 {
        assert_eq!(h.http(&get_request("/pub/v1/live")).await.status, 200);
    }
    let overloaded = h.http(&get_request("/pub/v1/seasons")).await;
    assert_eq!(
        (overloaded.status, overloaded.header("retry-after")),
        (503, Some("1"))
    );
    assert_eq!(overloaded.json()["code"], "overloaded");
    let metrics = h.server().public().unwrap().metrics();
    assert_eq!(get(&metrics.overloaded_total), 1);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_draining_server_closes_its_guests() {
    let mut h = Harness::start(|_| {}).await;
    let mut guest = h.guest().await;
    let server = h.server.take().unwrap();
    let stop = tokio::spawn(server.shutdown());
    assert_eq!(guest.recv_until("reconnect").await["t"], "reconnect");
    assert_eq!(guest.closed().await, Some(1012));
    stop.await.unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn refused_guest_subs_do_not_use_up_the_socket_slots() {
    let h = Harness::start(|_| {}).await;
    h.rated_game(1).await;
    let mut guest = h.guest().await;
    // Twice the four slots of a guest, each answered `gone` by the shard.
    for id in 100..108 {
        guest
            .send(json!({"t": "sub", "d": {"k": "game", "id": gid(id)}}))
            .await;
        let err = guest.recv_until("err").await;
        assert_eq!(
            (err["d"]["c"].clone(), err["d"]["g"].clone()),
            (json!("gone"), json!(gid(id)))
        );
    }
    guest
        .send(json!({"t": "sub", "d": {"k": "game", "id": gid(1)}}))
        .await;
    assert_eq!(guest.recv_until("full").await["d"]["g"], gid(1));
}
