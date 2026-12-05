//! The bot against the real server, stopped gracefully and started again in the middle of the
//! run, with players that stall past the shutdown grace and resignations and draw offers around
//! the drain. Asserted: every player finishes (no scenario failure), and the verifier finds
//! nothing with the stop recorded as a graceful kill (which loses nothing). Whether a client
//! comes back to a game that finished while it was away depends on timing, so the archive
//! answer is not asserted here; `arena-server/tests/store_server.rs` covers it.

use std::sync::Arc;
use std::time::Duration;

use arena_bot::ctx::PlayCfg;
use arena_bot::harness::{GenSpec, Generated, generate};
use arena_bot::ledger::Kill;
use arena_bot::rest::Api;
use arena_bot::scenario::{RunCfg, Scenario, read_ledger, run, verify_ledger};
use arena_bot::verify::Opts;
use arena_server::admin;
use arena_server::auth::Auth;
use arena_server::config::Config;
use arena_server::conn::unix_ms;
use arena_server::registry::NoticeHandler;
use arena_server::rest::ApiKey;
use arena_server::startup::{Running, StartParams, recover_and_start};
use arena_server::tls::TlsState;
use tokio::net::TcpListener;
use tokio::task::JoinHandle;
use tokio::time::sleep;

fn cfg(ledger: std::path::PathBuf) -> RunCfg {
    let play = PlayCfg {
        seed: 11,
        think_median_ms: 40.0,
        think_sigma: 0.4,
        // Mostly resignations (the opponent of a stalled player ends the game while it does not
        // read), some agreed draws.
        plan_weights: [0.8, 0.2, 0.0, 0.0, 0.0],
        plies: (4, 12),
        max_plies: 30,
        // A share of the players stops reading, across the stop and past the shutdown grace.
        slow_fraction: 0.4,
        stall_ms: 6_000,
        seek_gap_ms: (50, 300),
        ..PlayCfg::default()
    };
    RunCfg {
        scenario: Scenario::Games,
        play,
        games: 16,
        ramp_per_s: 1_000,
        duration: Duration::from_secs(10),
        drain: Duration::from_secs(45),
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
        // The stop comes from the test: the ledger is checked afterwards with that kill.
        defer_verify: true,
        attach: None,
        audience: None,
    }
}

/// The server and its admin listener on the generated addresses; a restart binds them again.
async fn start(config: &Config, generated: &Generated) -> (Running, JoinHandle<()>) {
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
    let params = || async {
        StartParams {
            auth: Arc::clone(&auth),
            tls: Arc::clone(&tls),
            listener: TcpListener::bind(config.listen.ws_addr).await.unwrap(),
            notices: Arc::new(|_| {}) as NoticeHandler,
        }
    };
    // The previous process's database lock and pool connections may still be closing.
    let mut attempts = 0;
    let running = loop {
        match recover_and_start(config, params().await).await {
            Ok(running) => break running,
            Err(_) if attempts < 100 => {
                attempts += 1;
                sleep(Duration::from_millis(50)).await;
            }
            Err(error) => panic!("start: {error}"),
        }
    };
    let admin_listener = TcpListener::bind(generated.admin).await.unwrap();
    let app = admin::app(&running, config, Some(api_key));
    let task = tokio::spawn(async move {
        let _ = axum::serve(admin_listener, app).await;
    });
    (running, task)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_graceful_restart_in_the_middle_of_play_leaves_nobody_hanging() {
    let dir = tempfile::tempdir().unwrap();
    let mut spec = GenSpec::new(dir.path(), 400);
    spec.shards = 4;
    let generated = generate(&spec).unwrap();
    let mut config = Config::load(Some(&generated.config_path), std::iter::empty()).unwrap();
    config.limits.shutdown_grace_ms = 500;
    config.validate().unwrap();
    let (running, admin_task) = start(&config, &generated).await;

    let ledger_path = dir.path().join("ledger.jsonl");
    let target = generated.target(true).unwrap();
    let bots = tokio::spawn(run(cfg(ledger_path.clone()), target, None));

    sleep(Duration::from_secs(4)).await;
    let stopped_at = unix_ms();
    admin_task.abort();
    let report = running.shutdown().await;
    assert_eq!(report.lost_records, 0, "{report:?}");
    let (running, admin_task) = start(&config, &generated).await;

    let report = bots.await.unwrap().unwrap();
    assert!(report.failures.is_empty(), "{:?}", report.failures);
    assert!(report.play.games_ended_seen > 8, "{}", report.text());

    let api = Api::new(generated.admin, &generated.api_key);
    let text = std::fs::read_to_string(&ledger_path).unwrap();
    let (recs, mut kills) = read_ledger(&text).unwrap();
    assert!(kills.is_empty());
    kills.push(Kill::at(stopped_at, true));
    let verified = verify_ledger(&api, recs, kills, Opts::default())
        .await
        .unwrap();
    assert!(verified.ok, "{:?}", verified.violations);
    admin_task.abort();
    running.shutdown().await;
}
