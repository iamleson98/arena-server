//! Attach mode against the real server started in this process: the generated certificate as
//! the CA file, tickets from the generated key file, REST and `/metrics` over the admin
//! listener. The bot runs as its own process (the command line a person types) while the server
//! serves from the test's runtime.

use std::path::Path;
use std::process::Output;
use std::sync::Arc;

use arena_bot::attach::{AttachArgs, AttachSpec};
use arena_bot::harness::{GenSpec, Generated, generate};
use arena_bot::net;
use arena_bot::report::RunReport;
use arena_server::admin;
use arena_server::auth::Auth;
use arena_server::config::Config;
use arena_server::conn::unix_ms;
use arena_server::registry::NoticeHandler;
use arena_server::rest::ApiKey;
use arena_server::startup::{Running, StartParams, recover_and_start};
use arena_server::tls::TlsState;
use tokio::net::TcpListener;
use tokio::process::Command;

struct Node {
    generated: Generated,
    dir: tempfile::TempDir,
    _running: Running,
}

async fn start_node() -> Node {
    let dir = tempfile::tempdir().unwrap();
    let mut spec = GenSpec::new(dir.path(), 400);
    spec.shards = 4;
    let generated = generate(&spec).unwrap();
    let config = Config::load(Some(&generated.config_path), std::iter::empty()).unwrap();
    config.validate().unwrap();
    let auth = Arc::new(Auth::from_config(&config.auth, unix_ms()).unwrap());
    let tls = Arc::new(
        TlsState::from_files(
            &config.tls.cert_file,
            &config.tls.key_file,
            config.tls.session_tickets,
        )
        .unwrap(),
    );
    let api_key = ApiKey::from_config(&config.api).unwrap().unwrap();
    let running = recover_and_start(
        &config,
        StartParams {
            auth,
            tls,
            listener: TcpListener::bind(config.listen.ws_addr).await.unwrap(),
            notices: Arc::new(|_| {}) as NoticeHandler,
        },
    )
    .await
    .unwrap();
    let admin_listener = TcpListener::bind(config.listen.admin_addr).await.unwrap();
    let app = admin::app(&running, &config, Some(api_key));
    tokio::spawn(async move { axum::serve(admin_listener, app).await });
    Node {
        generated,
        dir,
        _running: running,
    }
}

fn attach_flags(node: &Node) -> Vec<String> {
    let dir = node.dir.path();
    let path = |name: &str| dir.join(name).display().to_string();
    vec![
        "--attach".to_owned(),
        format!("https://localhost:{}", node.generated.ws.port()),
        "--admin-url".to_owned(),
        format!("http://127.0.0.1:{}", node.generated.admin.port()),
        "--api-key-file".to_owned(),
        path("api.key"),
        "--ticket-key-file".to_owned(),
        path("ticket-signing.key"),
        "--kid".to_owned(),
        "bot-1".to_owned(),
    ]
}

async fn bot(args: &[String]) -> Output {
    Command::new(env!("CARGO_BIN_EXE_arena-bot"))
        .args(args)
        .output()
        .await
        .unwrap()
}

fn games(node: &Node, trust: &[&str], report: &Path, ledger: &Path) -> Vec<String> {
    let mut args = vec!["run".to_owned(), "games".to_owned()];
    args.extend(attach_flags(node));
    args.extend(trust.iter().map(ToString::to_string));
    for flag in [
        "--games",
        "6",
        "--duration-s",
        "4",
        "--drain-s",
        "40",
        "--think-median-ms",
        "15",
        "--think-sigma",
        "0.5",
        "--plies",
        "4-14",
        "--max-plies",
        "24",
        "--ramp-per-s",
        "1000",
        "--report",
    ] {
        args.push(flag.to_owned());
    }
    args.push(report.display().to_string());
    args.push("--ledger".to_owned());
    args.push(ledger.display().to_string());
    args
}

fn text(out: &Output) -> String {
    format!(
        "{}\n{}",
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr)
    )
}

fn read_report(path: &Path) -> RunReport {
    serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_bot_attaches_over_tls_with_the_ca_file_and_verifies_two_runs_in_a_row() {
    let node = start_node().await;
    let ca = node.dir.path().join("tls").join("cert.pem");
    let out = node.dir.path();
    let ca = ca.display().to_string();
    let admin = format!("http://127.0.0.1:{}", node.generated.admin.port());

    let mut last = None;
    for run in 1..=2 {
        let (report, ledger) = (
            out.join(format!("r{run}.json")),
            out.join(format!("l{run}.jsonl")),
        );
        let output = bot(&games(&node, &["--ca-cert", &ca], &report, &ledger)).await;
        assert!(output.status.success(), "run {run}: {}", text(&output));
        let r = read_report(&report);
        assert!(r.ok, "{}", r.text());
        let info = r
            .attach
            .clone()
            .expect("an attached report names the server");
        assert!(info.tls_verified && info.host == "localhost");
        assert!(r.verify.archived >= 6, "{}", r.text());
        assert_eq!(r.verify.created, r.verify.archived, "{}", r.text());
        assert!(r.play.moves_acked > 50, "{}", r.text());
        // Measurement hygiene: the wire round trip, the bot's own load, the server's own timing.
        assert!(r.client.rtt.count > 0, "{}", r.text());
        assert!(r.client.loop_lag.count > 0);
        assert!(r.server.move_handle_p99_ms.is_some(), "{}", r.text());
        assert!(r.server.commit_p99_ms.is_some());
        last = Some((r, ledger));
    }

    // The ledger of the second run verifies again standalone, against the same server.
    let (second, ledger) = last.unwrap();
    assert!(second.verify.archived < 100);
    let verify = bot(&[
        "verify".to_owned(),
        "--ledger".to_owned(),
        ledger.display().to_string(),
        "--admin-url".to_owned(),
        admin,
        "--api-key-file".to_owned(),
        out.join("api.key").display().to_string(),
    ])
    .await;
    assert!(verify.status.success(), "{}", text(&verify));
    assert!(text(&verify).contains("0 violations"), "{}", text(&verify));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_self_signed_node_needs_the_loud_insecure_flag() {
    let node = start_node().await;
    let out = node.dir.path();
    let (report, ledger) = (out.join("r.json"), out.join("l.jsonl"));
    let output = bot(&games(&node, &["--insecure-skip-verify"], &report, &ledger)).await;
    assert!(output.status.success(), "{}", text(&output));
    assert!(
        String::from_utf8_lossy(&output.stderr).contains("WARNING: --insecure-skip-verify"),
        "{}",
        text(&output)
    );
    let r = read_report(&report);
    assert!(r.ok && !r.attach.as_ref().unwrap().tls_verified);
    assert!(r.text().contains("NOT CHECKED"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_certificate_the_ca_file_does_not_cover_is_refused_and_the_right_one_connects() {
    let node = start_node().await;
    let other = tempfile::tempdir().unwrap();
    let stranger = generate(&GenSpec::new(other.path(), 10)).unwrap();
    let spec = |ca: &Path| {
        AttachSpec::parse(&AttachArgs {
            attach: format!("https://localhost:{}", node.generated.ws.port()),
            admin_url: Some(format!("http://127.0.0.1:{}", node.generated.admin.port())),
            api_key_file: Some(node.dir.path().join("api.key")),
            ticket_key_file: Some(node.dir.path().join("ticket-signing.key")),
            kid: Some("bot-1".to_owned()),
            ca_cert: Some(ca.to_owned()),
            insecure_skip_verify: false,
        })
        .unwrap()
    };
    let wrong = spec(&other.path().join("tls").join("cert.pem"))
        .target(false)
        .await
        .unwrap();
    assert!(net::open(&wrong, None).await.is_err());
    let right = spec(&node.dir.path().join("tls").join("cert.pem"))
        .target(false)
        .await
        .unwrap();
    let mut ws = net::open(&right, None).await.unwrap();
    // The ticket from the key file is the one the server's keyring trusts.
    let hello = net::login(&mut ws, right.auth_ticket(4242)).await;
    assert!(hello.is_ok(), "{hello:?}");
    drop(stranger);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_deferred_run_only_plays_and_verify_checks_it_with_an_outside_kill() {
    let node = start_node().await;
    let out = node.dir.path();
    let ca = out.join("tls").join("cert.pem").display().to_string();
    let (report, ledger) = (out.join("r.json"), out.join("l.jsonl"));
    let mut args = games(&node, &["--ca-cert", &ca], &report, &ledger);
    args.push("--defer-verify".to_owned());
    let output = bot(&args).await;
    assert!(output.status.success(), "{}", text(&output));
    let r = read_report(&report);
    assert!(r.ok && r.verify_deferred && r.verify.games_checked == 0);
    assert!(r.text().contains("DEFERRED"), "{}", r.text());
    let body = std::fs::read_to_string(&ledger).unwrap();
    assert!(
        body.contains("feed_baseline"),
        "the ledger records where the feed stood"
    );
    // A kill that happened after every game ended (a minute from now) changes nothing.
    let later = unix_ms() + 60_000;
    let verify = bot(&[
        "verify".to_owned(),
        "--ledger".to_owned(),
        ledger.display().to_string(),
        "--admin-url".to_owned(),
        format!("http://127.0.0.1:{}", node.generated.admin.port()),
        "--api-key-file".to_owned(),
        out.join("api.key").display().to_string(),
        "--kill-at-ms".to_owned(),
        later.to_string(),
    ])
    .await;
    assert!(verify.status.success(), "{}", text(&verify));
}
