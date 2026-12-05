//! End to end: a real TLS WebSocket server on localhost with a generated certificate, real
//! clients that authenticate with signed tickets, games created through a shard input (the lobby
//! is a later slice) and played to mate, the journal commit gate, resume tokens, slow consumers,
//! hostile first frames and the admission limits.

use std::collections::HashSet;
use std::sync::Arc;
use std::time::Duration;

use arena_core::codec::CreateRec;
use arena_core::ids::GameId;
use arena_server::admission::Refusal;
use arena_server::auth::{Auth, Keyring, ResumeKeys, TicketSigner, TicketSpec};
use arena_server::close::CloseReason;
use arena_server::config::Config;
use arena_server::conn::{LiveGames, NoLiveGames, unix_ms};
use arena_server::journal_double::commit_all;
use arena_server::metrics::get;
use arena_server::registry::{NoticeHandler, RegistrySink};
use arena_server::server::Server;
use arena_server::shard::{ConnRef, ConnSink, CreateGame, Delivery, Input, PlayerInit};
use arena_server::tls::{TlsState, server_config};
use bytes::Bytes;
use futures_util::{SinkExt, StreamExt};
use rustls::RootCertStore;
use rustls::crypto::aws_lc_rs;
use rustls::pki_types::{PrivateKeyDer, ServerName};
use serde_json::{Value, json};
use tokio::net::{TcpListener, TcpStream};
use tokio::time::timeout;
use tokio_rustls::TlsConnector;
use tokio_rustls::client::TlsStream;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::{WebSocketStream, client_async};

const WAIT: Duration = Duration::from_secs(8);

struct Harness {
    server: Option<Server>,
    signer: TicketSigner,
    connector: TlsConnector,
}

impl Harness {
    async fn start(tweak: impl FnOnce(&mut Config)) -> Self {
        Self::start_with(tweak, Arc::new(NoLiveGames)).await
    }

    async fn start_with(tweak: impl FnOnce(&mut Config), live: Arc<dyn LiveGames>) -> Self {
        let mut config = Config::default();
        config.shards.count = 4;
        config.shards.queue = 256;
        config.limits.registry_shards = 4;
        config.limits.shutdown_grace_ms = 200;
        config.limits.per_ip_sockets = 1000;
        config.limits.max_sockets = 10_000;
        config.limits.new_conn_per_s = 10_000;
        config.limits.new_conn_burst = 10_000;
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
        let server = Server::start_with(&config, auth, tls, listener, notices, live).unwrap();
        Self {
            server: Some(server),
            signer,
            connector: TlsConnector::from(Arc::new(client)),
        }
    }

    fn server(&self) -> &Server {
        self.server.as_ref().expect("server running")
    }

    fn ticket(&self, user: u64, name: &str) -> String {
        self.signer.sign(&TicketSpec::new(user, name, unix_ms()))
    }

    async fn connect(&self) -> Client {
        let addr = self.server().local_addr();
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

    /// A socket that has sent a good ticket and received `hello`.
    async fn login(&self, user: u64, name: &str) -> (Client, Value) {
        let mut client = self.connect().await;
        client
            .send(json!({"t": "auth", "d": {"ticket": self.ticket(user, name)}}))
            .await;
        let hello = client.recv().await;
        assert_eq!(hello["t"], "hello", "{hello}");
        (client, hello)
    }

    /// Waits until some shard has journal records pending, then commits everything at once,
    /// as the writer will.
    async fn commit(&self) {
        let deadline = tokio::time::Instant::now() + WAIT;
        while commit_all(&self.server().journals()) == 0 {
            assert!(
                tokio::time::Instant::now() < deadline,
                "no journal record to commit"
            );
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    }

    async fn wait_until(&self, what: &str, mut ready: impl FnMut(&Server) -> bool) {
        let deadline = tokio::time::Instant::now() + WAIT;
        while !ready(self.server()) {
            assert!(tokio::time::Instant::now() < deadline, "timed out: {what}");
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    }

    /// Creates a game between two logged-in users through the shard input.
    async fn create_game(&self, game_id: u64, white: (u64, &str), black: (u64, &str)) {
        let registry = &self.server().ctx.registry;
        let player = |(user, name): (u64, &str)| PlayerInit {
            name: name.into(),
            rating: 1500,
            conn: registry.newest_conn(user),
        };
        let create = Input::CreateGame(Box::new(CreateGame {
            header: CreateRec {
                game_id,
                white: white.0,
                black: black.0,
                initial_cs: 18_000,
                increment_cs: 0,
                rated: false,
                perf: 1,
                start_ms: unix_ms(),
                flags: 0,
                source_id: 0,
            },
            white: player(white),
            black: player(black),
        }));
        self.server()
            .shard_for(game_id)
            .tx
            .send(create)
            .await
            .unwrap();
    }
}

struct Client {
    ws: WebSocketStream<TlsStream<TcpStream>>,
}

impl Client {
    async fn send(&mut self, value: Value) {
        self.send_text(&value.to_string()).await;
    }

    async fn send_text(&mut self, text: &str) {
        self.ws.send(Message::text(text)).await.unwrap();
    }

    /// The next text frame as JSON; pings and pongs are skipped.
    async fn recv(&mut self) -> Value {
        loop {
            let next = timeout(WAIT, self.ws.next())
                .await
                .expect("a frame within the wait");
            match next {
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

    /// Reads until the server closes; the close code and reason, `None` for a bare disconnect.
    async fn closed(&mut self) -> Option<(u16, String)> {
        loop {
            match timeout(WAIT, self.ws.next())
                .await
                .expect("the server closes within the wait")
            {
                Some(Ok(Message::Close(Some(frame)))) => {
                    return Some((u16::from(frame.code), frame.reason.to_string()));
                }
                Some(Ok(Message::Text(_) | Message::Ping(_) | Message::Pong(_))) => {}
                _ => return None,
            }
        }
    }

    /// Nothing but WebSocket pings and pongs arrives for `wait`.
    async fn expect_silence(&mut self, wait: Duration) {
        let deadline = tokio::time::Instant::now() + wait;
        loop {
            let left = deadline.saturating_duration_since(tokio::time::Instant::now());
            if left.is_zero() {
                return;
            }
            match timeout(left, self.ws.next()).await {
                Err(_) => return,
                Ok(Some(Ok(Message::Ping(_) | Message::Pong(_)))) => {}
                Ok(other) => panic!("expected silence, got {other:?}"),
            }
        }
    }
}

fn gid_text(game_id: u64) -> String {
    GameId::new(game_id).unwrap().to_base62()
}

fn mv(game: &str, uci: &str) -> Value {
    json!({"t": "move", "d": {"g": game, "u": uci}})
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn two_clients_play_to_mate_then_resume() {
    let h = Harness::start(|_| {}).await;
    let (mut alice, hello) = h.login(1001, "alice").await;
    let (mut bob, _) = h.login(1002, "bob").await;
    assert_eq!(hello["d"]["u"], "1001");
    assert_eq!(hello["d"]["name"], "alice");
    assert_eq!(hello["d"]["hb"], 10_000);
    assert_eq!(hello["d"]["idle"], 30_000);
    assert!(hello["d"]["ts"].as_u64().unwrap().abs_diff(unix_ms()) < 5_000);
    let resume = hello["d"]["resume"].as_str().unwrap().to_owned();
    assert!(resume.starts_with("r1."));

    let game_id = 0x0000_0123_4567;
    let gid = gid_text(game_id);
    h.create_game(game_id, (1001, "alice"), (1002, "bob")).await;
    // `start` is held back until the game's Create record is committed.
    alice.expect_silence(Duration::from_millis(300)).await;
    h.commit().await;
    let start = alice.recv_until("start").await;
    assert_eq!(
        (start["d"]["g"].as_str(), start["d"]["col"].as_str()),
        (Some(gid.as_str()), Some("w"))
    );
    assert_eq!(bob.recv_until("start").await["d"]["col"], "b");

    // Fool's mate: 1. f3 e5 2. g4 Qh4#.
    let plies = [
        ("f2f3", true),
        ("e7e5", false),
        ("g2g4", true),
        ("d8h4", false),
    ];
    for (ply, (uci, white)) in plies.into_iter().enumerate() {
        let mover = if white { &mut alice } else { &mut bob };
        mover.send(mv(&gid, uci)).await;
        for client in [&mut alice, &mut bob] {
            let frame = client.recv_until("move").await;
            let d = &frame["d"];
            assert_eq!(d["g"], gid.as_str());
            assert_eq!(d["u"], uci);
            assert_eq!(d["v"], ply + 1);
            for side in ["w", "b"] {
                let cs = d["c"][side].as_u64().unwrap();
                assert!((17_000..=18_000).contains(&cs), "clock {side} = {cs} cs");
            }
        }
    }

    // The mate is on the board, but `end` waits for its End record to be durable.
    alice.expect_silence(Duration::from_millis(300)).await;
    bob.expect_silence(Duration::from_millis(100)).await;
    h.commit().await;
    for client in [&mut alice, &mut bob] {
        let end = client.recv_until("end").await;
        assert_eq!(end["d"]["st"], "mate");
        assert_eq!(end["d"]["res"], "0-1");
        assert_eq!(end["d"]["v"], 5);
    }

    // Alice drops and comes back with the resume token alone: no ticket, no portal.
    drop(alice);
    h.wait_until("alice's socket is gone", |s| {
        s.ctx.registry.newest_conn(1001).is_none()
    })
    .await;
    let mut again = h.connect().await;
    again
        .send(json!({"t": "auth", "d": {"resume": resume}}))
        .await;
    let hello2 = again.recv().await;
    assert_eq!(
        (hello2["t"].as_str(), hello2["d"]["u"].as_str()),
        (Some("hello"), Some("1001"))
    );
    assert_ne!(
        hello2["d"]["resume"],
        resume.as_str(),
        "a fresh token every login"
    );
    again
        .send(json!({"t": "sub", "d": {"k": "game", "id": gid}}))
        .await;
    let full = again.recv_until("full").await;
    assert_eq!(full["d"]["g"], gid.as_str());
    assert_eq!(full["d"]["moves"], "f2f3 e7e5 g2g4 d8h4");
    assert_eq!(full["d"]["res"], "0-1");
    assert_eq!(full["d"]["st"], "mate");
    assert_eq!(full["d"]["w"]["u"], "alice");
    assert_eq!(full["d"]["b"]["u"], "bob");
    // And her move is refused: the game is over, whichever socket asks.
    again.send(mv(&gid, "a2a3")).await;
    assert_eq!(again.recv_until("err").await["d"]["c"], "over");

    let m = &h.server().ctx.metrics;
    assert_eq!(get(&m.auth_ticket_total), 2);
    assert_eq!(get(&m.auth_resume_total), 1);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_forged_user_field_cannot_take_a_seat() {
    let h = Harness::start(|_| {}).await;
    let (mut alice, _) = h.login(1001, "alice").await;
    let (mut bob, _) = h.login(1002, "bob").await;
    let game_id = 0x0000_0777;
    let gid = gid_text(game_id);
    h.create_game(game_id, (1001, "alice"), (1002, "bob")).await;
    h.commit().await;
    alice.recv_until("start").await;
    bob.recv_until("start").await;

    // Mallory has a valid ticket of her own and stuffs other users' ids into every field.
    let mut mallory = h.connect().await;
    mallory
        .send(json!({"t": "auth", "d": {
            "ticket": h.ticket(1003, "mallory"),
            "sub": "1001", "user": 1001, "u": "1001", "name": "alice",
        }, "user": 1001}))
        .await;
    let hello = mallory.recv().await;
    assert_eq!(
        (hello["d"]["u"].as_str(), hello["d"]["name"].as_str()),
        (Some("1003"), Some("mallory"))
    );
    mallory
        .send(json!({"t": "sub", "d": {"k": "game", "id": gid, "user": 1001, "u": 1001, "col": "w", "sub": "1001"}}))
        .await;
    let full = mallory.recv_until("full").await;
    assert_eq!(full["d"]["spec"], 1, "she is counted as a spectator");
    mallory.send(mv(&gid, "e2e4")).await;
    let err = mallory.recv_until("err").await;
    assert_eq!(err["d"]["c"], "notplayer");

    // Alice kept her seat: no `displaced`, and her move goes through.
    alice.send(mv(&gid, "e2e4")).await;
    let played = alice.recv_until("move").await;
    assert_eq!(played["d"]["u"], "e2e4");
    let seen_by_mallory = mallory.recv_until("move").await;
    assert_eq!(seen_by_mallory["d"]["u"], "e2e4");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn bad_first_frames_are_refused_with_4401() {
    let h = Harness::start(|c| c.limits.first_frame_timeout_ms = 400).await;
    let good = h.ticket(1, "ok");
    let cases: Vec<(&str, Message)> = vec![
        (
            "a game frame",
            Message::text(r#"{"t":"move","d":{"g":"0000000a","u":"e2e4"}}"#),
        ),
        ("not json", Message::text("hello")),
        ("an empty text", Message::text("")),
        ("a binary frame", Message::binary(vec![1, 2, 3])),
        ("a ticket in the wrong place", Message::text(good.clone())),
        (
            "garbage ticket",
            Message::text(r#"{"t":"auth","d":{"ticket":"v4.public.AAAA"}}"#),
        ),
        (
            "both credentials",
            Message::text(
                json!({"t": "auth", "d": {"ticket": good.clone(), "resume": "r1.00"}}).to_string(),
            ),
        ),
        (
            "bad resume",
            Message::text(r#"{"t":"auth","d":{"resume":"r1.deadbeef"}}"#),
        ),
    ];
    for (what, message) in cases {
        let mut client = h.connect().await;
        client.ws.send(message).await.unwrap();
        let (code, reason) = client
            .closed()
            .await
            .unwrap_or_else(|| panic!("{what}: no close frame"));
        assert_eq!(code, 4401, "{what}");
        assert_eq!(
            reason, "unauthorized",
            "{what}: the same words for every cause"
        );
    }
    // Silence: nothing within the first-frame timeout.
    let mut quiet = h.connect().await;
    assert_eq!(quiet.closed().await.map(|c| c.0), Some(4401));
    // An oversized frame never reaches the parser: 4400.
    let mut big = h.connect().await;
    big.ws.send(Message::text("x".repeat(3000))).await.unwrap();
    assert_eq!(big.closed().await.map(|c| c.0), Some(4400));

    let m = &h.server().ctx.metrics;
    assert!(get(&m.auth_rejects_total[arena_server::auth::Reject::NoFrame.index()]) >= 1);
    assert_eq!(get(&m.sockets), 0);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn replayed_expired_and_foreign_tickets_are_refused() {
    let h = Harness::start(|_| {}).await;
    let ticket = h.ticket(5, "five");
    for expect_ok in [true, false] {
        let mut c = h.connect().await;
        c.send(json!({"t": "auth", "d": {"ticket": ticket}})).await;
        if expect_ok {
            assert_eq!(c.recv().await["t"], "hello");
        } else {
            assert_eq!(
                c.closed().await.map(|c| c.0),
                Some(4401),
                "a ticket works once"
            );
        }
    }
    let now = unix_ms();
    let mut old = TicketSpec::new(6, "six", now - 120_000);
    old.exp_ms = now - 60_000;
    let (stranger, _) = TicketSigner::generate("portal-1").unwrap();
    let mut wrong_aud = TicketSpec::new(7, "seven", now);
    wrong_aud.aud = "something-else".to_owned();
    let mut long = TicketSpec::new(8, "eight", now);
    long.exp_ms = now + 3_600_000;
    let tickets = [
        h.signer.sign(&old),
        stranger.sign(&TicketSpec::new(9, "nine", now)),
        h.signer
            .with_kid("rotated-away")
            .sign(&TicketSpec::new(10, "ten", now)),
        h.signer.sign(&wrong_aud),
        h.signer.sign(&long),
        h.signer.sign(&TicketSpec::new(11, "bad\u{202E}name", now)),
    ];
    for ticket in tickets {
        let mut c = h.connect().await;
        c.send(json!({"t": "auth", "d": {"ticket": ticket}})).await;
        assert_eq!(c.closed().await.map(|c| c.0), Some(4401));
    }
    let m = &h.server().ctx.metrics;
    use arena_server::auth::Reject;
    for (why, n) in [
        (Reject::Replay, 1),
        (Reject::Expired, 1),
        (Reject::Signature, 1),
        (Reject::UnknownKid, 1),
        (Reject::Audience, 1),
        (Reject::TooLong, 1),
        (Reject::Claims, 1),
    ] {
        assert_eq!(
            get(&m.auth_rejects_total[why.index()]),
            n,
            "{}",
            why.label()
        );
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_overflowing_queue_closes_the_socket_with_4408() {
    let h = Harness::start(|c| c.limits.outbound_queue = 2).await;
    let (mut client, _) = h.login(1, "slow").await;
    let registry = Arc::clone(&h.server().ctx.registry);
    let conn: ConnRef = registry.newest_conn(1).unwrap();
    let noop: NoticeHandler = Arc::new(|_| {});
    let mut sink = RegistrySink::new(Arc::clone(&registry), noop);
    // The shard runner's contract: try_send, and on Full call overflow.
    let frame = Bytes::from(vec![b' '; 60_000]);
    let mut full = false;
    for _ in 0..10_000 {
        if sink.try_send(conn, frame.clone()) == Delivery::Full {
            sink.overflow(conn);
            full = true;
            break;
        }
    }
    assert!(full, "a producer outruns a queue of two");
    let (code, reason) = client.closed().await.expect("close frame");
    assert_eq!((code, reason.as_str()), (4408, "slow consumer"));
    h.wait_until("socket removed", |s| s.ctx.registry.is_empty())
        .await;
    assert_eq!(
        get(&h.server().ctx.metrics.closed_total[CloseReason::SlowConsumer.index()]),
        1
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_client_that_stops_reading_is_dropped() {
    let h = Harness::start(|c| {
        c.limits.outbound_queue = 2;
        c.limits.write_timeout_ms = 300;
    })
    .await;
    // This client never reads: the TCP buffers fill and the socket task blocks in a write.
    let (_client, _) = h.login(1, "stalled").await;
    let registry = Arc::clone(&h.server().ctx.registry);
    let conn = registry.newest_conn(1).unwrap();
    let noop: NoticeHandler = Arc::new(|_| {});
    let mut sink = RegistrySink::new(Arc::clone(&registry), noop);
    let frame = Bytes::from(vec![b' '; 100_000]);
    let mut full = false;
    for _ in 0..20_000 {
        match sink.try_send(conn, frame.clone()) {
            Delivery::Sent => tokio::time::sleep(Duration::from_millis(1)).await,
            Delivery::Full => {
                sink.overflow(conn);
                full = true;
                break;
            }
            Delivery::Gone => break,
        }
    }
    assert!(full, "the queue filled behind a blocked write");
    h.wait_until("socket removed", |s| s.ctx.registry.is_empty())
        .await;
    let closed = &h.server().ctx.metrics.closed_total;
    assert_eq!(get(&closed[CloseReason::SlowConsumer.index()]), 1);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn silent_sockets_are_swept_and_heartbeats_keep_them() {
    let h = Harness::start(|c| {
        c.limits.idle_timeout_ms = 1_500;
        c.limits.heartbeat_ms = 500;
        c.limits.sweep_interval_ms = 200;
    })
    .await;
    let (mut quiet, _) = h.login(1, "quiet").await;
    let (mut alive, _) = h.login(2, "alive").await;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(8);
    let mut pongs = 0;
    let quiet_close = loop {
        alive.send(json!({"t": "p"})).await;
        // Drain what `alive` and `quiet` receive; `quiet` only answers WebSocket pings.
        while let Ok(Some(Ok(frame))) = timeout(Duration::from_millis(100), alive.ws.next()).await {
            if let Message::Text(text) = frame {
                let v: Value = serde_json::from_str(&text).unwrap();
                if v["t"] == "n" {
                    pongs += 1;
                    assert!(v["d"]["ts"].as_u64().unwrap().abs_diff(unix_ms()) < 5_000);
                }
            }
        }
        if let Ok(Some(Ok(Message::Close(Some(frame))))) =
            timeout(Duration::from_millis(100), quiet.ws.next()).await
        {
            break (u16::from(frame.code), frame.reason.to_string());
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "the silent socket was not closed"
        );
    };
    assert_eq!(quiet_close, (4408, "heartbeat timeout".to_owned()));
    assert!(pongs >= 3, "heartbeats are answered ({pongs})");
    assert_eq!(
        h.server().ctx.registry.len(),
        1,
        "the heartbeating socket stays"
    );
    assert_eq!(
        get(&h.server().ctx.metrics.closed_total[CloseReason::Silent.index()]),
        1
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_oldest_socket_of_a_user_is_closed_beyond_the_cap() {
    let h = Harness::start(|c| c.limits.per_user_sockets = 2).await;
    let (mut first, _) = h.login(42, "carol").await;
    let (mut second, _) = h.login(42, "carol").await;
    let (mut third, _) = h.login(42, "carol").await;
    let (code, reason) = first.closed().await.expect("close frame");
    assert_eq!(
        (code, reason.as_str()),
        (4409, "replaced by a newer socket")
    );
    second.expect_silence(Duration::from_millis(200)).await;
    third.expect_silence(Duration::from_millis(200)).await;
    assert_eq!(h.server().ctx.registry.conns_of(42).len(), 2);
    // Another user is unaffected.
    let (_other, _) = h.login(43, "dave").await;
    assert_eq!(h.server().ctx.registry.len(), 3);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_flood_of_frames_closes_with_4429() {
    let h = Harness::start(|_| {}).await;
    let (mut client, _) = h.login(1, "flood").await;
    for _ in 0..200 {
        if client.ws.send(Message::text(r#"{"t":"p"}"#)).await.is_err() {
            break;
        }
    }
    let (code, _) = client.closed().await.expect("close frame");
    assert_eq!(code, 4429);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn game_commands_without_a_handle_are_answered_with_err_gone() {
    let h = Harness::start(|_| {}).await;
    let (mut client, _) = h.login(1, "lost").await;
    client.send(mv("0000000a", "e2e4")).await;
    let err = client.recv().await;
    assert_eq!(
        (
            err["t"].as_str(),
            err["d"]["c"].as_str(),
            err["d"]["g"].as_str()
        ),
        (Some("err"), Some("gone"), Some("0000000a"))
    );
    client
        .send(json!({"t": "resign", "d": {"g": "0000000a"}}))
        .await;
    assert_eq!(client.recv().await["d"]["c"], "gone");
    // A malformed game frame is a protocol violation: 4400.
    client
        .send(json!({"t": "move", "d": {"g": "short", "u": "e2e4"}}))
        .await;
    assert_eq!(client.closed().await.map(|c| c.0), Some(4400));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn connections_beyond_the_per_address_cap_are_dropped_before_tls() {
    let h = Harness::start(|c| c.limits.per_ip_sockets = 2).await;
    let addr = h.server().local_addr();
    let _a = TcpStream::connect(addr).await.unwrap();
    let _b = TcpStream::connect(addr).await.unwrap();
    h.wait_until("two admitted", |s| s.ctx.admission.open() == 2)
        .await;
    let mut third = TcpStream::connect(addr).await.unwrap();
    // The server closes it without a byte: no TLS work for a refused address.
    let mut buf = [0u8; 8];
    let read = timeout(WAIT, tokio::io::AsyncReadExt::read(&mut third, &mut buf))
        .await
        .expect("closed quickly");
    assert!(matches!(read, Ok(0) | Err(_)));
    let m = &h.server().ctx.metrics;
    assert_eq!(get(&m.refused_total[Refusal::PerIpCap.index()]), 1);
    assert_eq!(h.server().ctx.admission.open(), 2);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn shutdown_tells_clients_to_reconnect_then_closes_them() {
    let mut h = Harness::start(|_| {}).await;
    let (mut client, _) = h.login(1, "stayer").await;
    let server = h.server.take().unwrap();
    let stopping = tokio::spawn(server.shutdown());
    let reconnect = client.recv().await;
    assert_eq!(reconnect["t"], "reconnect");
    assert!(reconnect["d"]["after_ms"].as_u64().unwrap() <= 500);
    let (code, reason) = client.closed().await.expect("close frame");
    assert_eq!((code, reason.as_str()), (1012, "restart"));
    let journals = timeout(WAIT, stopping)
        .await
        .expect("shutdown finishes")
        .unwrap();
    assert_eq!(journals.len(), 4);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn hostile_random_first_frames_never_break_the_server() {
    let h = Harness::start(|c| c.limits.first_frame_timeout_ms = 500).await;
    // A small deterministic generator keeps failures reproducible.
    let mut state = 0x2545_F491_4F6C_DD1D_u64;
    let mut next = move || {
        state ^= state << 13;
        state ^= state >> 7;
        state ^= state << 17;
        state
    };
    let attempts = 60;
    for i in 0..attempts {
        let len = (next() % 400) as usize;
        let bytes: Vec<u8> = (0..len).map(|_| (next() & 0xff) as u8).collect();
        let message = match i % 3 {
            0 => Message::binary(bytes),
            1 => Message::text(String::from_utf8_lossy(&bytes).into_owned()),
            _ => Message::text(format!(
                r#"{{"t":"auth","d":{{"ticket":"v4.public.{}"}}}}"#,
                String::from_utf8_lossy(&bytes).replace(['"', '\\'], "")
            )),
        };
        let mut client = h.connect().await;
        let _ = client.ws.send(message).await;
        let closed = client.closed().await;
        assert!(
            matches!(closed, Some((4401 | 4400, _)) | None),
            "{closed:?}"
        );
    }
    // Every socket task ended through its normal exit (one `closed` count each) ...
    let m = &h.server().ctx.metrics;
    let closed: u64 = m.closed_total.iter().map(get).sum();
    assert_eq!(closed, attempts);
    // ... and the server still serves.
    let (_client, hello) = h.login(1, "still-here").await;
    assert_eq!(hello["t"], "hello");
}

/// The lobby's answer to "does this user hold a live game?", for the tests.
struct Playing(HashSet<u64>);

impl LiveGames for Playing {
    fn has_live_game(&self, user: u64) -> bool {
        self.0.contains(&user)
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn while_shedding_only_users_with_a_live_game_are_admitted() {
    let h = Harness::start_with(|_| {}, Arc::new(Playing(HashSet::from([1001])))).await;
    let (_alice, hello) = h.login(1001, "alice").await;
    let resume = hello["d"]["resume"].as_str().unwrap().to_owned();
    h.server().ctx.admission.set_shedding(true);

    // A newcomer is turned away, after the ticket was checked (4503, not 4401).
    let mut bob = h.connect().await;
    bob.send(json!({"t": "auth", "d": {"ticket": h.ticket(2002, "bob")}}))
        .await;
    let (code, reason) = bob.closed().await.expect("close frame");
    assert_eq!((code, reason.as_str()), (4503, "retry-after=30"));

    // Alice, who holds a live game, is let back in: with her resume token ...
    let mut again = h.connect().await;
    again
        .send(json!({"t": "auth", "d": {"resume": resume}}))
        .await;
    let hello = again.recv().await;
    assert_eq!(
        (hello["t"].as_str(), hello["d"]["u"].as_str()),
        (Some("hello"), Some("1001"))
    );
    // ... or with a fresh ticket.
    let mut third = h.connect().await;
    third
        .send(json!({"t": "auth", "d": {"ticket": h.ticket(1001, "alice")}}))
        .await;
    assert_eq!(third.recv().await["t"], "hello");

    // A bad ticket is still 4401, shedding or not.
    let mut forged = h.connect().await;
    forged
        .send(json!({"t": "auth", "d": {"ticket": "v4.public.AAAA"}}))
        .await;
    assert_eq!(forged.closed().await.map(|c| c.0), Some(4401));

    let m = &h.server().ctx.metrics;
    assert_eq!(get(&m.refused_total[Refusal::Shed.index()]), 1);
    assert_eq!(get(&m.shed_admitted_total), 2);
    // When the writer catches up everyone is admitted again.
    h.server().ctx.admission.set_shedding(false);
    let (_bob, hello) = h.login(2002, "bob").await;
    assert_eq!(hello["t"], "hello");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_revoked_user_loses_sockets_and_logins_with_4403_until_cleared() {
    let h = Harness::start(|_| {}).await;
    let (mut mallory, hello) = h.login(666, "mallory").await;
    let (mut other_tab, _) = h.login(666, "mallory").await;
    let (mut alice, _) = h.login(1, "alice").await;
    let resume = hello["d"]["resume"].as_str().unwrap().to_owned();

    assert_eq!(h.server().ctx.revoke_user(666, u64::MAX).unwrap(), 2);
    for socket in [&mut mallory, &mut other_tab] {
        let (code, reason) = socket.closed().await.expect("close frame");
        assert_eq!((code, reason.as_str()), (4403, "access revoked"));
    }
    alice.expect_silence(Duration::from_millis(200)).await;

    // Neither a new ticket nor the resume token gets back in: 4403, not 4401, so the client
    // knows a new ticket will not help.
    let mut c = h.connect().await;
    c.send(json!({"t": "auth", "d": {"ticket": h.ticket(666, "mallory")}}))
        .await;
    assert_eq!(c.closed().await.map(|c| c.0), Some(4403));
    let mut c = h.connect().await;
    c.send(json!({"t": "auth", "d": {"resume": resume}})).await;
    assert_eq!(c.closed().await.map(|c| c.0), Some(4403));
    let m = &h.server().ctx.metrics;
    assert_eq!(
        get(&m.auth_rejects_total[arena_server::auth::Reject::Revoked.index()]),
        2
    );
    assert_eq!(get(&m.closed_total[CloseReason::Revoked.index()]), 4);

    // Lifting the ban lets the user back in.
    assert!(h.server().ctx.clear_revocation(666));
    let (_back, hello) = h.login(666, "mallory").await;
    assert_eq!(hello["t"], "hello");
    h.wait_until("only two sockets are left", |s| s.ctx.registry.len() == 2)
        .await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_full_replay_set_is_a_busy_server_not_a_bad_ticket() {
    let h = Harness::start(|c| c.auth.replay_cap = 1).await;
    let (_first, _) = h.login(1, "first").await;
    let mut second = h.connect().await;
    second
        .send(json!({"t": "auth", "d": {"ticket": h.ticket(2, "second")}}))
        .await;
    let (code, reason) = second.closed().await.expect("close frame");
    assert_eq!((code, reason.as_str()), (4503, "retry-after=30"));
    let m = &h.server().ctx.metrics;
    assert_eq!(
        get(&m.auth_rejects_total[arena_server::auth::Reject::ReplayFull.index()]),
        1
    );
}

/// Longer than a shard serves a cached `full` (1 s), so the next one counts the watchers anew.
const FULL_CACHE_AGE: Duration = Duration::from_millis(1_100);
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn one_socket_cannot_take_more_than_sixteen_spectator_seats() {
    let h = Harness::start(|_| {}).await;
    let ids: Vec<u64> = (500..518).collect();
    for &id in &ids {
        h.create_game(id, (10_000 + id, "w"), (20_000 + id, "b"))
            .await;
    }
    h.wait_until("all games exist", |s| {
        s.shards
            .iter()
            .map(|shard| shard.shared.metrics().games_created)
            .sum::<u64>()
            == ids.len() as u64
    })
    .await;
    let sub = |id: u64| json!({"t": "sub", "d": {"k": "game", "id": gid_text(id)}});
    let unsub = |id: u64| json!({"t": "unsub", "d": {"k": "game", "id": gid_text(id)}});

    let (mut greedy, _) = h.login(1, "greedy").await;
    for &id in &ids[..16] {
        greedy.send(sub(id)).await;
        let full = greedy.recv_until("full").await;
        assert_eq!(full["d"]["g"], gid_text(id).as_str());
        assert_eq!(full["d"]["spec"], 1);
    }
    // The 17th and 18th are refused by the socket layer; no shard hears of them.
    for &id in &ids[16..] {
        greedy.send(sub(id)).await;
        let err = greedy.recv_until("err").await;
        assert_eq!(
            (err["d"]["c"].as_str(), err["d"]["g"].as_str()),
            (Some("capacity"), Some(gid_text(id).as_str()))
        );
    }
    assert_eq!(get(&h.server().ctx.metrics.subs_refused_total), 2);
    // Subscribing again to a game it holds is a fresh `full`, not a new seat.
    greedy.send(sub(ids[3])).await;
    assert_eq!(greedy.recv_until("full").await["d"]["spec"], 1);
    // Leaving a game frees a seat: the 17th can now come in, the 18th still cannot.
    greedy.send(unsub(ids[0])).await;
    greedy.send(sub(ids[16])).await;
    assert_eq!(
        greedy.recv_until("full").await["d"]["g"],
        gid_text(ids[16]).as_str()
    );
    greedy.send(sub(ids[17])).await;
    assert_eq!(greedy.recv_until("err").await["d"]["c"], "capacity");

    // The seat it left is really free on the shard, and the ones it holds are held: a second
    // socket sees one spectator (the greedy one) in game 1 of the held ones and none in the
    // game that was left. A `full` is cached for up to a second (its `spec` may lag that much),
    // so the probe joins once the frames the greedy socket got have aged out.
    tokio::time::sleep(FULL_CACHE_AGE).await;
    let (mut probe, _) = h.login(2, "probe").await;
    probe.send(sub(ids[0])).await;
    assert_eq!(
        probe.recv_until("full").await["d"]["spec"],
        1,
        "only the probe"
    );
    probe.send(sub(ids[1])).await;
    assert_eq!(
        probe.recv_until("full").await["d"]["spec"],
        2,
        "greedy and the probe"
    );

    // When the greedy socket goes, every seat it held goes with it.
    drop(greedy);
    h.wait_until("greedy is gone", |s| s.ctx.registry.len() == 1)
        .await;
    // `ConnGone` follows the removal from the registry by an instant; the cached frames age out.
    tokio::time::sleep(FULL_CACHE_AGE).await;
    probe.send(sub(ids[2])).await;
    assert_eq!(probe.recv_until("full").await["d"]["spec"], 1);
    probe.send(sub(ids[1])).await;
    assert_eq!(probe.recv_until("full").await["d"]["spec"], 1);
}
