//! The bot against the real server started in this process: about 20 games over 40 sockets,
//! then the verifier on the result, and a mutation check that a tampered ledger fails.

use std::sync::Arc;
use std::time::Duration;

use arena_bot::ctx::PlayCfg;
use arena_bot::harness::{GenSpec, generate};
use arena_bot::rest::Api;
use arena_bot::scenario::{RunCfg, Scenario, read_ledger, run, verify_ledger};
use arena_bot::verify::Opts;
use arena_server::admin;
use arena_server::auth::Auth;
use arena_server::config::Config;
use arena_server::conn::unix_ms;
use arena_server::registry::NoticeHandler;
use arena_server::rest::ApiKey;
use arena_server::startup::{StartParams, recover_and_start};
use arena_server::tls::TlsState;
use tokio::net::TcpListener;

fn cfg(ledger: std::path::PathBuf) -> RunCfg {
    let play = PlayCfg {
        seed: 7,
        think_median_ms: 15.0,
        think_sigma: 0.5,
        plies: (4, 14),
        max_plies: 24,
        seek_gap_ms: (50, 300),
        ..PlayCfg::default()
    };
    RunCfg {
        scenario: Scenario::Games,
        play,
        games: 20,
        ramp_per_s: 1_000,
        duration: Duration::from_secs(6),
        drain: Duration::from_secs(40),
        idle_sockets: 0,
        spectators: 0,
        slow_spectators: 0,
        crash_after: (Duration::ZERO, Duration::ZERO),
        graceful_restart: false,
        post_crash: Duration::ZERO,
        storm_after: Duration::ZERO,
        storm_window: Duration::ZERO,
        storm_deadline: Duration::ZERO,
        require_noisy_close: false,
        max_move_p99_ms: 0.0,
        verify: Opts::default(),
        ledger_path: Some(ledger),
        sample_every: Duration::from_millis(500),
        command: "test".to_owned(),
        user_offset: 0,
        server_stats_cmd: None,
        defer_verify: false,
        attach: None,
        audience: None,
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn twenty_games_verify_clean_and_a_tampered_ledger_fails() {
    let dir = tempfile::tempdir().unwrap();
    let mut spec = GenSpec::new(dir.path(), 400);
    spec.shards = 4;
    let generated = generate(&spec).unwrap();
    let config = Config::load(Some(&generated.config_path), std::iter::empty()).unwrap();
    config.validate().unwrap();
    let boot = unix_ms();
    let auth = Arc::new(Auth::from_config(&config.auth, boot).unwrap());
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

    let ledger_path = dir.path().join("ledger.jsonl");
    let target = generated.target(true).unwrap();
    let report = run(cfg(ledger_path.clone()), target, None).await.unwrap();
    assert!(report.ok, "{}", report.text());
    assert!(report.verify.archived >= 20, "{}", report.text());
    assert!(report.play.moves_acked > 100, "{}", report.text());
    assert_eq!(report.verify.created, report.verify.archived);
    assert!(report.sockets.peak_open >= 40, "{}", report.text());

    // The ledger file verifies again, standalone, against the live server.
    let text = std::fs::read_to_string(&ledger_path).unwrap();
    let (recs, kills) = read_ledger(&text).unwrap();
    assert_eq!(recs.len() as u64, report.verify.created);
    let api = Api::new(generated.admin, &generated.api_key);
    let clean = verify_ledger(&api, recs.clone(), kills.clone(), Opts::default())
        .await
        .unwrap();
    assert!(clean.ok, "{:?}", clean.violations);

    // Mutation: change one acked move in the ledger; the verifier must notice.
    let mut tampered = recs;
    let victim = tampered
        .iter_mut()
        .find(|r| r.end.is_some() && !r.acks.is_empty())
        .unwrap();
    victim.acks[0].uci = if victim.acks[0].uci == "h2h4" {
        "h2h3"
    } else {
        "h2h4"
    }
    .to_owned();
    let broken = verify_ledger(&api, tampered, kills, Opts::default())
        .await
        .unwrap();
    assert!(!broken.ok);
    assert!(
        broken.by_kind.contains_key("acked-move-differs"),
        "{:?}",
        broken.by_kind
    );

    let metrics = api.metrics().await.unwrap();
    assert_eq!(
        metrics.sum("arena_store_quarantined_total").unwrap_or(0.0),
        0.0
    );
    drop(running);
}
