use arena_core::codec::{MoveRec, Outcome, Status};
use serde_json::Value;

use super::*;
use crate::shard::{UciBuf, shard_of};

const WC: ConnRef = ConnRef {
    idx: 1,
    generation: 1,
};
const BC: ConnRef = ConnRef {
    idx: 2,
    generation: 1,
};
const S1: ConnRef = ConnRef {
    idx: 3,
    generation: 1,
};
const S2: ConnRef = ConnRef {
    idx: 4,
    generation: 1,
};
const S3: ConnRef = ConnRef {
    idx: 5,
    generation: 1,
};
const WHITE_ID: u64 = 100;
const BLACK_ID: u64 = 200;

fn header(game_id: u64, initial_cs: u32, increment_cs: u32) -> codec::CreateRec {
    codec::CreateRec {
        game_id,
        white: WHITE_ID,
        black: BLACK_ID,
        initial_cs,
        increment_cs,
        rated: true,
        perf: 1,
        start_ms: 0,
        flags: 0,
        source_id: 0,
    }
}

fn player(name: &str, conn: Option<ConnRef>) -> PlayerInit {
    PlayerInit {
        name: name.into(),
        rating: 1500,
        conn,
    }
}

fn create_input(game_id: u64, initial_cs: u32, inc_cs: u32) -> Input {
    Input::CreateGame(Box::new(CreateGame {
        header: header(game_id, initial_cs, inc_cs),
        white: player("alice", Some(WC)),
        black: player("bob", Some(BC)),
    }))
}

fn mv(conn: ConnRef, game: GameHandle, uci: &str, recv_cs: u64) -> Input {
    Input::Move(MoveIn {
        conn,
        game,
        mv: MoveSpec::Uci(UciBuf::new(uci).unwrap()),
        recv_cs,
        lag_claim_cs: None,
        server_rtt_cs: None,
        expected_v: None,
    })
}

fn act(conn: ConnRef, game: GameHandle, action: Action) -> Input {
    Input::Act { conn, game, action }
}

fn created(fx: &Effects) -> GameHandle {
    fx.notices
        .iter()
        .find_map(|n| match n {
            Notice::Created { handle, .. } => Some(*handle),
            _ => None,
        })
        .expect("Created notice")
}

fn recovered(fx: &Effects) -> GameHandle {
    fx.notices
        .iter()
        .find_map(|n| match n {
            Notice::Recovered { handle, .. } => Some(*handle),
            _ => None,
        })
        .expect("Recovered notice")
}

/// JSON frames addressed to `conn`, in order.
fn frames_to(fx: &Effects, conn: ConnRef) -> Vec<Value> {
    fx.frames
        .iter()
        .filter(|f| fx.targets(f.to).contains(&conn))
        .map(|f| serde_json::from_slice(&f.bytes).expect("frame is json"))
        .collect()
}

fn kinds(fx: &Effects, conn: ConnRef) -> Vec<String> {
    frames_to(fx, conn)
        .iter()
        .map(|v| v["t"].as_str().unwrap().to_owned())
        .collect()
}

fn err_code(fx: &Effects, conn: ConnRef) -> Option<String> {
    frames_to(fx, conn)
        .iter()
        .find(|v| v["t"] == "err")
        .map(|v| v["d"]["c"].as_str().unwrap().to_owned())
}

fn move_records(fx: &Effects) -> Vec<MoveRec> {
    fx.journal
        .iter()
        .filter_map(|r| match r {
            JournalRec::Move(m) => Some(m.clone()),
            _ => None,
        })
        .collect()
}

/// A game `gid` between WC and BC at time 0.
fn new_game(core: &mut ShardCore, gid: u64, initial_cs: u32, inc_cs: u32) -> GameHandle {
    created(&core.step(0, create_input(gid, initial_cs, inc_cs)))
}

/// Plays `ucis` alternately, one every 10 cs starting at `from_cs`; returns the time after.
fn play(core: &mut ShardCore, h: GameHandle, ucis: &[&str], from_cs: u64) -> u64 {
    let mut t = from_cs;
    for (i, uci) in ucis.iter().enumerate() {
        let conn = if i % 2 == 0 { WC } else { BC };
        let fx = core.step(t, mv(conn, h, uci, t));
        assert!(err_code(&fx, conn).is_none(), "{uci} refused");
        t += 10;
    }
    t
}

const OPENING: [&str; 2] = ["e2e4", "e7e5"];

fn header_only_snapshot(game_id: u64, initial_cs: u32, inc_cs: u32) -> SnapshotRec {
    SnapshotRec {
        header: header(game_id, initial_cs, inc_cs),
        moves: Vec::new(),
        clk_cs: Vec::new(),
        white_cs: initial_cs,
        black_cs: initial_cs,
        status: Status::Started,
    }
}

fn recover_input(snapshot: SnapshotRec, tail: Vec<MoveRec>) -> Input {
    Input::Recover(Box::new(RecoverIn {
        snapshot,
        tail,
        white: player("alice", None),
        black: player("bob", None),
    }))
}

#[test]
fn create_emits_gated_start_journal_and_notices() {
    let mut core = ShardCore::new(ShardConfig::default());
    let fx = core.step(7, create_input(1, 18_000, 0));
    assert_eq!(fx.journal.len(), 1);
    assert!(matches!(fx.journal[0], JournalRec::Create(_)));
    assert_eq!(core.journal_seq(), 1);
    assert_eq!(fx.frames.len(), 2);
    assert!(fx.frames.iter().all(|f| f.gate == Some(1)));
    assert_eq!(frames_to(&fx, WC)[0]["d"]["col"], "w");
    assert_eq!(frames_to(&fx, BC)[0]["d"]["col"], "b");
    let binds = fx
        .notices
        .iter()
        .filter(|n| matches!(n, Notice::Bound { .. }))
        .count();
    assert_eq!(binds, 2);
    // 3+0 is blitz: 30 s to make the first move.
    assert_eq!(fx.next_wake, Some(7 + 3_000));
    assert_eq!(fx.metrics.games_created, 1);
}

#[test]
fn create_is_refused_for_duplicates_capacity_and_draining() {
    let refusal = |fx: &Effects| match fx.notices[0] {
        Notice::CreateRefused { why, .. } => why,
        _ => panic!("not refused"),
    };
    let mut core = ShardCore::new(ShardConfig {
        max_games: 1,
        ..ShardConfig::default()
    });
    new_game(&mut core, 1, 18_000, 0);
    assert_eq!(
        refusal(&core.step(0, create_input(1, 18_000, 0))),
        Refusal::Duplicate
    );
    assert_eq!(
        refusal(&core.step(0, create_input(2, 18_000, 0))),
        Refusal::Capacity
    );
    let mut core = ShardCore::new(ShardConfig::default());
    core.step(0, Input::Drain { after_ms: 100 });
    assert_eq!(
        refusal(&core.step(0, create_input(3, 18_000, 0))),
        Refusal::Draining
    );
    let mut core = ShardCore::new(ShardConfig::default());
    assert_eq!(
        refusal(&core.step(0, create_input(1 << 47, 18_000, 0))),
        Refusal::BadId
    );
}

#[test]
fn move_happy_path_acks_both_and_journals() {
    let mut core = ShardCore::new(ShardConfig::default());
    let h = new_game(&mut core, 1, 18_000, 0);
    let fx = core.step(5, mv(WC, h, "e2e4", 4));
    for conn in [WC, BC] {
        let frames = frames_to(&fx, conn);
        assert_eq!(frames.len(), 1);
        let d = &frames[0]["d"];
        assert_eq!(
            (frames[0]["t"].as_str(), d["v"].as_u64()),
            (Some("move"), Some(1))
        );
        assert_eq!(
            (d["u"].as_str(), d["s"].as_str()),
            (Some("e2e4"), Some("e4"))
        );
        assert_eq!(d["c"]["w"], 18_000);
    }
    assert_eq!(fx.journal.len(), 1);
    let JournalRec::Move(rec) = &fx.journal[0] else {
        panic!("not a move record");
    };
    assert_eq!((rec.ply, rec.recv_ms, rec.clk_after_cs), (1, 40, 18_000));
    // The first-move timer now runs for black.
    assert_eq!(fx.next_wake, Some(4 + 3_000));
    assert_eq!(fx.metrics.moves, 1);
}

#[test]
fn illegal_and_malformed_moves_change_nothing() {
    let mut core = ShardCore::new(ShardConfig::default());
    let h = new_game(&mut core, 1, 18_000, 0);
    play(&mut core, h, &OPENING, 10);
    let before = core.view(h).unwrap().clock.clone();
    let plies = core.view(h).unwrap().game.ply();
    for (uci, code) in [
        ("e2e5", "illegal"),
        ("a1a1", "illegal"),
        ("zzzz", "badmove"),
    ] {
        let fx = core.step(50, mv(WC, h, uci, 50));
        assert_eq!(err_code(&fx, WC).as_deref(), Some(code), "{uci}");
        assert!(frames_to(&fx, BC).is_empty());
        assert!(fx.journal.is_empty());
    }
    let view = core.view(h).unwrap();
    assert_eq!(*view.clock, before);
    assert_eq!(view.game.ply(), plies);
}

#[test]
fn wrong_turn_and_non_player_are_refused() {
    let mut core = ShardCore::new(ShardConfig::default());
    let h = new_game(&mut core, 1, 18_000, 0);
    let fx = core.step(1, mv(BC, h, "e7e5", 1));
    assert_eq!(err_code(&fx, BC).as_deref(), Some("turn"));
    let fx = core.step(2, mv(S1, h, "e2e4", 2));
    assert_eq!(err_code(&fx, S1).as_deref(), Some("notplayer"));
    assert_eq!(core.view(h).unwrap().game.ply(), 0);
}

#[test]
fn stale_v_is_refused_with_a_full() {
    let mut core = ShardCore::new(ShardConfig::default());
    let h = new_game(&mut core, 1, 18_000, 0);
    let Input::Move(mut m) = mv(WC, h, "e2e4", 1) else {
        unreachable!()
    };
    m.expected_v = Some(5);
    let fx = core.step(1, Input::Move(m));
    assert_eq!(kinds(&fx, WC), ["err", "full"]);
    assert!(frames_to(&fx, BC).is_empty());
    assert_eq!(core.view(h).unwrap().game.ply(), 0);
    m.expected_v = Some(0);
    let fx = core.step(2, Input::Move(m));
    assert_eq!(kinds(&fx, WC), ["move"]);
}

#[test]
fn resign_ends_with_records_and_refuses_before_ply_two() {
    let mut core = ShardCore::new(ShardConfig::default());
    let h = new_game(&mut core, 1, 18_000, 0);
    let fx = core.step(1, act(WC, h, Action::Resign));
    assert_eq!(err_code(&fx, WC).as_deref(), Some("tooearly"));
    let t = play(&mut core, h, &OPENING, 10);
    let fx = core.step(t, act(WC, h, Action::Resign));
    let end = &frames_to(&fx, BC)[0];
    assert_eq!(
        (end["t"].as_str(), end["d"]["st"].as_str()),
        (Some("end"), Some("resign"))
    );
    assert_eq!(end["d"]["res"], "0-1");
    assert!(matches!(fx.journal.last(), Some(JournalRec::End(r)) if r.status == Status::Resign));
    assert_eq!(fx.ended.len(), 1);
    let ended = &fx.ended[0];
    assert_eq!(
        (ended.outcome, ended.status),
        (Outcome::Black, Status::Resign)
    );
    assert_eq!(ended.moves.len(), 2);
    assert_eq!(ended.clk_cs.len(), 2);
    assert_eq!(ended.rating_hints, [1500, 1500]);
    assert!(fx.notices.is_empty(), "{:?}", fx.notices);
    assert!(
        matches!(
            fx.gated_notices.as_slice(),
            [GatedNotice {
                notice: Notice::EndDurable { game_id: 1, .. },
                ..
            }]
        ),
        "the players are free once the End commits: {:?}",
        fx.gated_notices
    );
    let fx = core.step(t + 1, act(BC, h, Action::Resign));
    assert!(fx.notices.is_empty(), "a refused command ends nothing");
    assert_eq!(err_code(&fx, BC).as_deref(), Some("over"));
}

#[test]
fn mate_ends_after_the_move_frame() {
    let mut core = ShardCore::new(ShardConfig::default());
    let h = new_game(&mut core, 1, 18_000, 0);
    let t = play(&mut core, h, &["f2f3", "e7e5", "g2g4"], 10);
    let fx = core.step(t, mv(BC, h, "d8h4", t));
    assert_eq!(kinds(&fx, WC), ["move", "end"]);
    let frames = frames_to(&fx, WC);
    assert_eq!(frames[0]["d"]["v"], 4);
    assert_eq!(frames[1]["d"]["v"], 5);
    assert_eq!(frames[1]["d"]["st"], "mate");
    assert_eq!(fx.ended[0].outcome, Outcome::Black);
    assert_eq!(fx.journal.len(), 2, "Move then End");
    assert!(core.view(h).unwrap().finished);
}

#[test]
fn draw_offer_decline_cooldown_and_accept() {
    let mut core = ShardCore::new(ShardConfig::default());
    let h = new_game(&mut core, 1, 18_000, 0);
    let t = play(&mut core, h, &OPENING, 10);
    let fx = core.step(t, act(WC, h, Action::DrawOffer));
    let offer = &frames_to(&fx, BC)[0];
    assert_eq!(offer["t"], "offer");
    assert_eq!(
        (offer["d"]["by"].as_str(), offer["d"]["on"].as_bool()),
        (Some("w"), Some(true))
    );
    assert_eq!(offer["d"]["v"], 3);
    let fx = core.step(t, act(WC, h, Action::DrawOffer));
    assert_eq!(err_code(&fx, WC).as_deref(), Some("offerpending"));
    let fx = core.step(t, act(BC, h, Action::DrawDecline));
    let off = &frames_to(&fx, WC)[0];
    assert_eq!(
        (off["d"]["by"].as_str(), off["d"]["on"].as_bool()),
        (Some("w"), Some(false))
    );
    let fx = core.step(t, act(WC, h, Action::DrawOffer));
    assert_eq!(err_code(&fx, WC).as_deref(), Some("cooldown"));
    let fx = core.step(t, act(BC, h, Action::DrawOffer));
    assert_eq!(kinds(&fx, WC), ["offer"]);
    let fx = core.step(t, act(WC, h, Action::DrawAccept));
    let end = &frames_to(&fx, BC)[0];
    assert_eq!(
        (end["d"]["st"].as_str(), end["d"]["res"].as_str()),
        (Some("draw"), Some("1/2-1/2"))
    );
    assert_eq!(fx.ended[0].outcome, Outcome::Draw);
}

#[test]
fn opponent_move_clears_a_pending_offer() {
    let mut core = ShardCore::new(ShardConfig::default());
    let h = new_game(&mut core, 1, 18_000, 0);
    let t = play(&mut core, h, &OPENING, 10);
    core.step(t, act(WC, h, Action::DrawOffer));
    let fx = core.step(t + 1, mv(WC, h, "g1f3", t + 1));
    assert_eq!(
        kinds(&fx, BC),
        ["move"],
        "the offerer's own move keeps the offer"
    );
    let fx = core.step(t + 2, mv(BC, h, "b8c6", t + 2));
    let frames = frames_to(&fx, WC);
    assert_eq!(kinds(&fx, WC), ["move", "offer"]);
    assert_eq!(frames[1]["d"]["on"], false);
    assert_eq!(frames[1]["d"]["by"], "w");
    assert_eq!(
        frames[1]["d"]["v"].as_u64().unwrap(),
        frames[0]["d"]["v"].as_u64().unwrap() + 1
    );
}

#[test]
fn abort_only_before_ply_two() {
    let mut core = ShardCore::new(ShardConfig::default());
    let h = new_game(&mut core, 1, 18_000, 0);
    let fx = core.step(1, act(BC, h, Action::Abort));
    let end = &frames_to(&fx, WC)[0];
    assert_eq!(
        (end["d"]["st"].as_str(), end["d"]["res"].as_str()),
        (Some("aborted"), Some("*"))
    );
    assert_eq!(
        (fx.ended[0].status, fx.ended[0].outcome),
        (Status::Aborted, Outcome::None)
    );
    let h2 = new_game(&mut core, 2, 18_000, 0);
    let t = play(&mut core, h2, &OPENING, 10);
    let fx = core.step(t, act(WC, h2, Action::Abort));
    assert_eq!(err_code(&fx, WC).as_deref(), Some("notabortable"));
}

#[test]
fn first_move_timeout_is_no_start() {
    let mut core = ShardCore::new(ShardConfig::default());
    let h = new_game(&mut core, 1, 18_000, 0);
    let fx = core.step(2_999, Input::Tick);
    assert!(fx.ended.is_empty());
    let fx = core.step(3_000, Input::Tick);
    assert_eq!(frames_to(&fx, WC)[0]["d"]["st"], "noStart");
    assert_eq!(fx.ended[0].status, Status::NoStart);
    assert!(core.view(h).unwrap().finished);
    // White moves, black never answers: the window restarts at the move's stamp.
    let h2 = new_game(&mut core, 2, 18_000, 0);
    core.step(3_100, mv(WC, h2, "e2e4", 3_100));
    let fx = core.step(6_099, Input::Tick);
    assert!(fx.ended.is_empty());
    let fx = core.step(6_100, Input::Tick);
    assert_eq!(fx.ended[0].status, Status::NoStart);
}

#[test]
fn window_numbers_scale_with_the_time_control() {
    let c = |secs: u32, inc: u32| ClockConfig::new(secs * 100, inc * 100);
    assert_eq!(first_move_window_cs(&c(60, 0)), 3_000);
    assert_eq!(first_move_window_cs(&c(600, 0)), 6_000);
    assert_eq!(first_move_window_cs(&c(1_800, 0)), 18_000);
    assert_eq!(abandon_window_cs(&c(60, 0)), 1_000);
    assert_eq!(abandon_window_cs(&c(180, 0)), 2_000);
    assert_eq!(abandon_window_cs(&c(600, 0)), 4_000);
    assert_eq!(abandon_window_cs(&c(1_800, 0)), 6_000);
}

/// 10 s game: after `e2e4 e7e5` white's flag deadline is `10 + 1000 + 50`.
fn flag_game() -> (ShardCore, GameHandle, u64) {
    let mut core = ShardCore::new(ShardConfig::default());
    let h = new_game(&mut core, 1, 1_000, 0);
    play(&mut core, h, &OPENING, 0);
    let deadline = core.view(h).unwrap().clock.flag_deadline_cs().unwrap();
    assert_eq!(deadline, 10 + 1_000 + 50);
    (core, h, deadline)
}

#[test]
fn flag_timer_ends_the_game_at_deadline_plus_slack() {
    let (mut core, h, deadline) = flag_game();
    let slack = core.config().flag_slack_cs;
    let fx = core.step(deadline, Input::Tick);
    assert!(fx.ended.is_empty(), "nothing before the slack elapsed");
    assert_eq!(fx.next_wake, Some(deadline + slack));
    let fx = core.step(deadline + slack, Input::Tick);
    let end = &frames_to(&fx, BC)[0];
    assert_eq!(
        (end["d"]["st"].as_str(), end["d"]["res"].as_str()),
        (Some("outoftime"), Some("0-1"))
    );
    assert_eq!(end["d"]["c"]["w"], 0);
    assert!(core.view(h).unwrap().finished);
    assert_eq!(fx.metrics.flags, 1);
}

#[test]
fn move_within_the_deadline_wins_over_the_timer() {
    let (mut core, h, deadline) = flag_game();
    let slack = core.config().flag_slack_cs;
    let Input::Move(mut m) = mv(WC, h, "g1f3", deadline - 5) else {
        unreachable!()
    };
    m.lag_claim_cs = Some(50);
    m.server_rtt_cs = Some(50);
    let fx = core.step(deadline + 1, Input::Move(m));
    assert_eq!(kinds(&fx, BC), ["move"]);
    // The queued input was stepped first; the old timer fires and finds a newer deadline.
    let fx = core.step(deadline + slack, Input::Tick);
    assert!(fx.ended.is_empty());
    assert!(!core.view(h).unwrap().finished);
    assert!(fx.next_wake.is_some_and(|w| w > deadline + slack));
}

#[test]
fn move_out_of_time_flags_itself_and_is_not_journaled() {
    let (mut core, h, deadline) = flag_game();
    let fx = core.step(deadline + 1, mv(WC, h, "g1f3", deadline));
    let frames = frames_to(&fx, BC);
    assert_eq!(kinds(&fx, BC), ["end"]);
    assert_eq!(frames[0]["d"]["st"], "outoftime");
    assert_eq!(
        core.view(h).unwrap().game.ply(),
        2,
        "the late move was not applied"
    );
    assert!(move_records(&fx).is_empty());
    assert_eq!(fx.ended[0].moves.len(), 2);
}

#[test]
fn flag_claim_is_verified_by_the_server_at_the_next_tick() {
    let (mut core, h, deadline) = flag_game();
    let slack = core.config().flag_slack_cs;
    let claim = |core: &mut ShardCore, conn, now| {
        let fx = core.step(now, act(conn, h, Action::Flag));
        assert!(fx.frames.is_empty(), "claims are answered at the tick");
        assert_eq!(fx.next_wake, Some(now), "a tick is due");
        core.step(now, Input::Tick)
    };
    let fx = claim(&mut core, BC, deadline + slack - 1);
    assert_eq!(err_code(&fx, BC).as_deref(), Some("notflagged"));
    let fx = claim(&mut core, WC, deadline + slack);
    assert_eq!(
        err_code(&fx, WC).as_deref(),
        Some("notflagged"),
        "cannot flag yourself"
    );
    assert!(
        fx.ended.is_empty() || fx.ended[0].status == Status::OutOfTime,
        "the timer fires after the claims"
    );
    // The valid claim: handled before the timers of the same tick.
    let (mut core, h, deadline) = flag_game();
    core.step(deadline + slack, act(BC, h, Action::Flag));
    let fx = core.step(deadline + slack, Input::Tick);
    assert_eq!(frames_to(&fx, WC)[0]["d"]["st"], "outoftime");
    assert_eq!(fx.ended.len(), 1);
    assert_eq!(fx.metrics.flags, 1);
    let _ = h;
}

#[test]
fn a_flag_claim_never_beats_a_move_stamped_before_the_deadline() {
    let (mut core, h, deadline) = flag_game();
    let slack = core.config().flag_slack_cs;
    // The claim is first in the queue, the opponent's winning move second.
    core.step(deadline + slack, act(BC, h, Action::Flag));
    let Input::Move(mut m) = mv(WC, h, "g1f3", deadline - 5) else {
        unreachable!()
    };
    m.lag_claim_cs = Some(50);
    m.server_rtt_cs = Some(50);
    let fx = core.step(deadline + slack, Input::Move(m));
    assert_eq!(kinds(&fx, BC), ["move"]);
    let fx = core.step(deadline + slack, Input::Tick);
    assert_eq!(err_code(&fx, BC).as_deref(), Some("notflagged"));
    assert!(!core.view(h).unwrap().finished);
}

#[test]
fn flag_slack_is_clamped_and_the_timer_flags_one_centisecond_after() {
    let mut core = ShardCore::new(ShardConfig {
        flag_slack_cs: 0,
        ..ShardConfig::default()
    });
    assert_eq!(core.config().flag_slack_cs, 1);
    let h = new_game(&mut core, 1, 1_000, 0);
    play(&mut core, h, &OPENING, 0);
    let deadline = core.view(h).unwrap().clock.flag_deadline_cs().unwrap();
    let fx = core.step(deadline, Input::Tick);
    assert!(fx.ended.is_empty());
    assert_eq!(fx.next_wake, Some(deadline + 1));
    let fx = core.step(deadline + 1, Input::Tick);
    assert_eq!(fx.ended.len(), 1);
}

#[test]
fn abandon_claim_window_and_presence() {
    let mut core = ShardCore::new(ShardConfig::default());
    let h = new_game(&mut core, 1, 18_000, 0);
    let t = play(&mut core, h, &OPENING, 10);
    let fx = core.step(t, Input::ConnGone { conn: BC });
    let presence = &frames_to(&fx, WC)[0];
    assert_eq!(presence["t"], "presence");
    assert_eq!(
        (presence["d"]["w"].as_bool(), presence["d"]["b"].as_bool()),
        (Some(true), Some(false))
    );
    assert_eq!(presence["d"]["claim"], 20, "blitz window is 20 s");
    let fx = core.step(t + 1_999, act(WC, h, Action::ClaimAbandon));
    assert_eq!(err_code(&fx, WC).as_deref(), Some("claimearly"));
    let fx = core.step(t + 2_000, Input::Tick);
    assert_eq!(frames_to(&fx, WC)[0]["d"]["claim"], 0);
    let fx = core.step(t + 2_000, act(WC, h, Action::ClaimAbandon));
    let end = &frames_to(&fx, WC)[0];
    assert_eq!(
        (end["d"]["st"].as_str(), end["d"]["res"].as_str()),
        (Some("abandon"), Some("1-0"))
    );
}

#[test]
fn returning_cancels_the_abandon_claim() {
    let mut core = ShardCore::new(ShardConfig::default());
    let h = new_game(&mut core, 1, 18_000, 0);
    let t = play(&mut core, h, &OPENING, 10);
    core.step(t, Input::ConnGone { conn: BC });
    let fx = core.step(t + 100, Input::ConnBack { conn: BC });
    assert_eq!(kinds(&fx, BC), ["full", "presence"]);
    assert_eq!(frames_to(&fx, WC)[0]["d"]["b"], true);
    let fx = core.step(t + 5_000, act(WC, h, Action::ClaimAbandon));
    assert_eq!(err_code(&fx, WC).as_deref(), Some("present"));
    assert_eq!(core.view(h).unwrap().conns, [Some(WC), Some(BC)]);
}

#[test]
fn a_new_socket_replaces_the_player_and_the_old_one_watches() {
    let mut core = ShardCore::new(ShardConfig::default());
    let h = new_game(&mut core, 1, 18_000, 0);
    let fresh = ConnRef {
        idx: 9,
        generation: 1,
    };
    let fx = core.step(
        5,
        Input::Subscribe {
            conn: fresh,
            game_id: 1,
            user: Some(WHITE_ID),
            guest: false,
        },
    );
    assert_eq!(kinds(&fx, fresh), ["full", "presence"]);
    let view = core.view(h).unwrap();
    assert_eq!(view.conns, [Some(fresh), Some(BC)]);
    assert_eq!(view.spectators, 1);
    // The old socket cannot move any more, but it still sees the game.
    let fx = core.step(6, mv(WC, h, "e2e4", 6));
    assert_eq!(err_code(&fx, WC).as_deref(), Some("notplayer"));
    let fx = core.step(7, mv(fresh, h, "e2e4", 7));
    assert_eq!(kinds(&fx, WC), ["move"]);
    // Its death does not mark the player gone.
    core.step(8, Input::ConnGone { conn: WC });
    assert_eq!(core.view(h).unwrap().conns[0], Some(fresh));
}

/// A live 1+1 game with four plies played, its `Move` records and its final stored clock.
fn four_ply_journal() -> (Vec<MoveRec>, Clock) {
    let mut live = ShardCore::new(ShardConfig::default());
    let h = new_game(&mut live, 1, 6_000, 100);
    let mut tail = Vec::new();
    let mut t = 100;
    for (i, uci) in ["e2e4", "e7e5", "g1f3", "b8c6"].iter().enumerate() {
        let conn = if i % 2 == 0 { WC } else { BC };
        tail.extend(move_records(&live.step(t, mv(conn, h, uci, t))));
        t += 50;
    }
    (tail, live.view(h).unwrap().clock.clone())
}

#[test]
fn recovery_pause_resumes_on_the_side_to_move_or_after_thirty_seconds() {
    let (tail, expected) = four_ply_journal();
    assert_eq!(tail.len(), 4);

    let mut core = ShardCore::new(ShardConfig::default());
    let fx = core.step(
        1_000,
        recover_input(header_only_snapshot(1, 6_000, 100), tail.clone()),
    );
    let handle = recovered(&fx);
    {
        let view = core.view(handle).unwrap();
        assert_eq!(view.game.ply(), 4);
        assert_eq!(view.clock.running(), None, "paused");
        for color in [Color::White, Color::Black] {
            assert_eq!(view.clock.remaining(color), expected.remaining(color));
        }
        assert_eq!(view.clock.turn(), Color::White);
        assert_eq!(view.conns, [None, None]);
    }
    // The only timer is the end of the 30 s pause: abandon windows start at the resume.
    assert_eq!(fx.next_wake, Some(1_000 + 3_000));

    // The side to move reconnecting resumes the clock at that moment.
    let back = ConnRef {
        idx: 7,
        generation: 1,
    };
    let fx = core.step(
        1_500,
        Input::Subscribe {
            conn: back,
            game_id: 1,
            user: Some(WHITE_ID),
            guest: false,
        },
    );
    assert_eq!(kinds(&fx, back), ["full", "presence", "clock"]);
    let view = core.view(handle).unwrap();
    assert_eq!(view.clock.running(), Some(Color::White));
    assert_eq!(view.clock.since_cs(), Some(1_500));
    assert_eq!(
        view.clock.remaining(Color::White),
        expected.remaining(Color::White)
    );

    // Without anyone, the pause ends after 30 s.
    let mut core = ShardCore::new(ShardConfig::default());
    let handle = recovered(&core.step(
        1_000,
        recover_input(header_only_snapshot(1, 6_000, 100), tail),
    ));
    core.step(3_999, Input::Tick);
    assert_eq!(core.view(handle).unwrap().clock.running(), None);
    core.step(4_000, Input::Tick);
    let view = core.view(handle).unwrap();
    assert_eq!(view.clock.running(), Some(Color::White));
    assert_eq!(view.clock.since_cs(), Some(4_000));
}

#[test]
fn the_side_not_on_move_does_not_resume_a_recovered_clock() {
    let (tail, _) = four_ply_journal();
    let mut core = ShardCore::new(ShardConfig::default());
    let handle = recovered(&core.step(0, recover_input(header_only_snapshot(1, 6_000, 100), tail)));
    let bc = ConnRef {
        idx: 8,
        generation: 1,
    };
    let fx = core.step(
        1,
        Input::Subscribe {
            conn: bc,
            game_id: 1,
            user: Some(BLACK_ID),
            guest: false,
        },
    );
    assert_eq!(kinds(&fx, bc), ["full", "presence"]);
    assert_eq!(core.view(handle).unwrap().clock.running(), None);
    let fx = core.step(2, mv(bc, handle, "d2d4", 2));
    assert_eq!(err_code(&fx, bc).as_deref(), Some("turn"));
}

#[test]
fn recover_reports_failures_and_duplicates() {
    let mut core = ShardCore::new(ShardConfig::default());
    new_game(&mut core, 1, 6_000, 0);
    let fx = core.step(0, recover_input(header_only_snapshot(1, 6_000, 0), vec![]));
    assert!(matches!(
        fx.notices[0],
        Notice::RecoverRefused {
            why: Refusal::Duplicate,
            ..
        }
    ));
    let gap = MoveRec {
        game_id: 2,
        ply: 3,
        packed_move: 12 | (28 << 6),
        clk_after_cs: 1,
        recv_ms: 0,
    };
    let fx = core.step(
        0,
        recover_input(header_only_snapshot(2, 6_000, 0), vec![gap]),
    );
    assert!(matches!(
        fx.notices[0],
        Notice::RecoverFailed { game_id: 2, .. }
    ));
    let fx = core.step(0, recover_input(header_only_snapshot(3, 6_000, 0), vec![]));
    assert!(matches!(
        fx.notices[0],
        Notice::Recovered { game_id: 3, .. }
    ));
}

#[test]
fn a_game_that_was_already_mated_is_ended_on_recovery() {
    // The mating move was journaled but the crash lost the End record.
    let mut live = ShardCore::new(ShardConfig::default());
    let h = new_game(&mut live, 1, 6_000, 0);
    let mut tail = Vec::new();
    let mut t = 10;
    for (i, uci) in ["f2f3", "e7e5", "g2g4", "d8h4"].iter().enumerate() {
        let conn = if i % 2 == 0 { WC } else { BC };
        tail.extend(move_records(&live.step(t, mv(conn, h, uci, t))));
        t += 10;
    }
    assert_eq!(tail.len(), 4);
    let mut core = ShardCore::new(ShardConfig::default());
    let fx = core.step(50, recover_input(header_only_snapshot(1, 6_000, 0), tail));
    assert_eq!(fx.ended.len(), 1);
    assert_eq!(fx.ended[0].status, Status::Mate);
    assert_eq!(fx.ended[0].outcome, Outcome::Black);
    assert!(matches!(fx.journal.last(), Some(JournalRec::End(_))));
    assert!(core.view(recovered(&fx)).unwrap().finished);
}

fn snapshots(fx: &Effects) -> Vec<SnapshotRec> {
    fx.journal
        .iter()
        .filter_map(|r| match r {
            JournalRec::Snapshot(s) => Some(s.clone()),
            _ => None,
        })
        .collect()
}

#[test]
fn a_recovered_game_journals_a_snapshot_of_itself_at_once() {
    let (tail, expected) = four_ply_journal();
    let mut core = ShardCore::new(ShardConfig::default());
    let fx = core.step(
        1_000,
        recover_input(header_only_snapshot(1, 6_000, 100), tail),
    );
    let handle = recovered(&fx);
    // Its only durable copy is in the tables read at start; the next rotation drops the older
    // one, so the recovery writes the game into the table the writer is appending to.
    assert_eq!(fx.journal.len(), 1);
    assert_eq!(core.journal_seq(), 1);
    let [snapshot] = snapshots(&fx).try_into().expect("exactly one snapshot");
    assert_eq!(snapshot.game_id(), 1);
    assert_eq!(snapshot.moves, core.view(handle).unwrap().game.moves());
    assert_eq!(snapshot.clk_cs.len(), 4);
    assert_eq!(
        [snapshot.white_cs as i32, snapshot.black_cs as i32],
        [
            expected.remaining(Color::White),
            expected.remaining(Color::Black)
        ]
    );
    assert_eq!(snapshot.status, Status::Started);
    // That snapshot alone rebuilds the same game in the next process.
    let mut next = ShardCore::new(ShardConfig::default());
    let again = recovered(&next.step(0, recover_input(snapshot, vec![])));
    let (a, b) = (core.view(handle).unwrap(), next.view(again).unwrap());
    assert_eq!(a.game.moves(), b.game.moves());
    assert_eq!(a.clk_cs, b.clk_cs);
    for color in [Color::White, Color::Black] {
        assert_eq!(a.clock.remaining(color), b.clock.remaining(color));
    }
    // A game that is over at recovery has its End record instead: no snapshot.
    let mut mated = ShardCore::new(ShardConfig::default());
    let mut live = ShardCore::new(ShardConfig::default());
    let h = new_game(&mut live, 1, 6_000, 0);
    let mut tail = Vec::new();
    for (i, uci) in ["f2f3", "e7e5", "g2g4", "d8h4"].iter().enumerate() {
        let conn = if i % 2 == 0 { WC } else { BC };
        tail.extend(move_records(
            &live.step(10 + 10 * i as u64, mv(conn, h, uci, 10)),
        ));
    }
    let fx = mated.step(50, recover_input(header_only_snapshot(1, 6_000, 0), tail));
    assert!(snapshots(&fx).is_empty());
    assert!(matches!(fx.journal.as_slice(), [JournalRec::End(_)]));
}

#[test]
fn a_game_that_cannot_be_recovered_is_archived_as_aborted_not_dropped() {
    let aborted = |fx: &Effects, id: u64| {
        assert!(
            matches!(fx.journal.as_slice(), [JournalRec::End(e)]
                if e.game_id == id && e.status == Status::Aborted && e.outcome == Outcome::None),
            "an End record keeps the next start from trying again: {:?}",
            fx.journal
        );
        let [ended] = fx.ended.as_slice() else {
            panic!("one archive entry");
        };
        assert_eq!(
            (ended.header.game_id, ended.status, ended.outcome),
            (id, Status::Aborted, Outcome::None)
        );
        assert_eq!(ended.moves.len(), ended.clk_cs.len());
        assert_eq!(fx.metrics.games_recover_aborted, 1);
        ended.clone()
    };

    // A journal with a gap cannot be replayed: archived without moves.
    let mut core = ShardCore::new(ShardConfig::default());
    let gap = MoveRec {
        game_id: 2,
        ply: 3,
        packed_move: 12 | (28 << 6),
        clk_after_cs: 1,
        recv_ms: 0,
    };
    let fx = core.step(
        500,
        recover_input(header_only_snapshot(2, 6_000, 0), vec![gap]),
    );
    assert!(matches!(
        fx.notices[0],
        Notice::RecoverFailed { game_id: 2, .. }
    ));
    let ended = aborted(&fx, 2);
    assert!(ended.moves.is_empty());
    assert_eq!(ended.rating_hints, [1500, 1500]);
    assert_eq!(core.games_in_memory(), 0);

    // A shard that is full refuses a game it could replay: archived with its moves.
    let (tail, _) = four_ply_journal();
    let mut full = ShardCore::new(ShardConfig {
        max_games: 0,
        ..ShardConfig::default()
    });
    let fx = full.step(
        500,
        recover_input(header_only_snapshot(1, 6_000, 100), tail),
    );
    assert!(matches!(
        fx.notices[0],
        Notice::RecoverRefused {
            why: Refusal::Capacity,
            ..
        }
    ));
    assert_eq!(aborted(&fx, 1).moves.len(), 4);

    // A duplicate is a game that is alive, and a draining shard leaves the game in the journal
    // for the next start: neither is archived.
    let mut live = ShardCore::new(ShardConfig::default());
    new_game(&mut live, 1, 6_000, 0);
    let fx = live.step(0, recover_input(header_only_snapshot(1, 6_000, 0), vec![]));
    assert!(fx.journal.is_empty() && fx.ended.is_empty());
    live.step(1, Input::Drain { after_ms: 0 });
    let fx = live.step(2, recover_input(header_only_snapshot(2, 6_000, 0), vec![]));
    assert!(matches!(
        fx.notices[0],
        Notice::RecoverRefused {
            why: Refusal::Draining,
            ..
        }
    ));
    assert!(fx.journal.is_empty() && fx.ended.is_empty());
}

#[test]
fn snapshot_passes_wait_for_announced_recoveries() {
    let mut core = ShardCore::new(ShardConfig::default());
    core.step(0, Input::ExpectRecoveries { count: 2 });
    core.step(0, Input::ExpectRecoveries { count: 1 });
    assert_eq!(core.recoveries_pending(), 3, "announcements add up");

    // No pass moves while a recovery is outstanding: it cannot wrap, so it cannot be confirmed
    // and the old table cannot be dropped under a game that is not journaled yet.
    let fx = pass_step(&mut core, 100, true);
    let p = fx.snapshot.unwrap();
    assert!(p.deferred && !p.wrapped && p.failed.is_none());
    assert!(fx.journal.is_empty());

    // Every outcome counts, refusals and failures too.
    core.step(0, recover_input(header_only_snapshot(1, 6_000, 0), vec![]));
    assert_eq!(core.recoveries_pending(), 2);
    assert!(pass_step(&mut core, 100, false).snapshot.unwrap().deferred);
    core.step(0, recover_input(header_only_snapshot(1, 6_000, 0), vec![]));
    let gap = MoveRec {
        game_id: 2,
        ply: 3,
        packed_move: 12 | (28 << 6),
        clk_after_cs: 1,
        recv_ms: 0,
    };
    core.step(
        0,
        recover_input(header_only_snapshot(2, 6_000, 0), vec![gap]),
    );
    assert_eq!(core.recoveries_pending(), 0);

    let fx = pass_step(&mut core, 100, true);
    let p = fx.snapshot.unwrap();
    assert!(!p.deferred && p.wrapped && p.failed.is_none());
    assert_eq!(snapshots(&fx).len(), 1, "game 1 is in the pass");

    // An outcome nobody announced does not underflow.
    core.step(0, recover_input(header_only_snapshot(9, 6_000, 0), vec![]));
    assert_eq!(core.recoveries_pending(), 0);

    // Shutdown is the last chance to journal every live game: it is never deferred.
    core.step(0, Input::ExpectRecoveries { count: 5 });
    let fx = core.step(1, Input::Shutdown);
    let p = fx.snapshot.unwrap();
    assert!(!p.deferred && p.wrapped);
    assert_eq!(snapshots(&fx).len(), 2);
}

#[test]
fn unsubscribe_by_id_frees_the_seat_without_a_handle() {
    let mut core = ShardCore::new(ShardConfig::default());
    let h = new_game(&mut core, 1, 18_000, 0);
    core.step(
        1,
        Input::Subscribe {
            conn: S1,
            game_id: 1,
            user: None,
            guest: false,
        },
    );
    assert_eq!(core.view(h).unwrap().spectators, 1);
    core.step(
        2,
        Input::UnsubscribeId {
            conn: S1,
            game_id: 1,
        },
    );
    assert_eq!(core.view(h).unwrap().spectators, 0);
    // A game that does not exist (or is gone) is a no-op: no frame, no notice, no record.
    let fx = core.step(
        3,
        Input::UnsubscribeId {
            conn: S1,
            game_id: 99,
        },
    );
    assert!(fx.frames.is_empty() && fx.notices.is_empty() && fx.journal.is_empty());
}

#[test]
fn a_queued_frame_pins_exactly_its_own_bytes() {
    let mut core = ShardCore::new(ShardConfig::default());
    let h = new_game(&mut core, 1, 18_000, 0);
    core.step(
        1,
        Input::Subscribe {
            conn: S1,
            game_id: 1,
            user: None,
            guest: false,
        },
    );
    // The frames of a stretch of play, kept the way a slow socket's queue keeps them.
    let mut queue: Vec<Bytes> = Vec::new();
    let mut t = 10;
    for (i, uci) in [
        "e2e4", "e7e5", "g1f3", "b8c6", "f1c4", "g8f6", "d2d3", "f8c5",
    ]
    .iter()
    .enumerate()
    {
        let conn = if i % 2 == 0 { WC } else { BC };
        let fx = core.step(t, mv(conn, h, uci, t));
        queue.extend(fx.frames.into_iter().map(|f| f.bytes));
        t += 10;
    }
    assert!(queue.len() >= 8);
    let wire_bytes: usize = queue.iter().map(Bytes::len).sum();
    // Each frame is the only owner of an allocation as long as its own text: taking it back as
    // a `BytesMut` fails when it shares a block (the old split-off frames did) and shows the
    // whole allocation otherwise.
    let mut pinned = 0;
    for frame in queue {
        let len = frame.len();
        let owned = frame
            .try_into_mut()
            .expect("a frame does not share a block with anything else");
        assert_eq!(owned.capacity(), len);
        pinned += owned.capacity();
    }
    assert_eq!(
        pinned, wire_bytes,
        "N queued frames pin the sum of their sizes"
    );
}

#[test]
fn the_scratch_buffer_is_released_after_a_big_frame() {
    let mut buf = BytesMut::new();
    let mut fx = Effects::default();
    let mut seq = 0;
    let cfg = ShardConfig::default();
    let mut out = Out {
        buf: &mut buf,
        fx: &mut fx,
        seq: &mut seq,
        cfg: &cfg,
    };
    bytes::BufMut::put_bytes(out.buf, b' ', 3 * SCRATCH_KEEP);
    out.send_conn(WC, None);
    assert!(
        out.buf.capacity() <= SCRATCH_KEEP,
        "a big frame's buffer is not kept"
    );
    assert_eq!(out.fx.frames[0].bytes.len(), 3 * SCRATCH_KEEP);
    bytes::BufMut::put_bytes(out.buf, b' ', 100);
    out.send_conn(WC, None);
    assert!(out.buf.is_empty());
}

#[test]
fn finished_games_are_evicted_and_stale_handles_are_harmless() {
    let mut core = ShardCore::new(ShardConfig::default());
    let h = new_game(&mut core, 1, 18_000, 0);
    core.step(10, act(WC, h, Action::Abort));
    let fx = core.step(10 + 5_999, Input::Tick);
    assert!(fx.notices.is_empty());
    let fx = core.step(10 + 6_000, Input::Tick);
    assert!(matches!(fx.notices[0], Notice::Evicted { game_id: 1, .. }));
    assert_eq!(core.games_in_memory(), 0);
    assert!(core.view(h).is_none());

    // The slot is reused by a new game; the old handle must not reach it.
    let h2 = new_game(&mut core, 2, 18_000, 0);
    assert_eq!(h2.key, h.key);
    assert_ne!(h2.generation, h.generation);
    let fx = core.step(6_100, mv(WC, h, "e2e4", 6_100));
    assert_eq!(err_code(&fx, WC).as_deref(), Some("gone"));
    assert_eq!(fx.frames.len(), 1, "only the error to the sender");
    assert_eq!(core.view(h2).unwrap().game.ply(), 0);
    assert_eq!(fx.metrics.stale_handles, 1);
    let fx = core.step(
        6_100,
        Input::Resync {
            conn: WC,
            game: h,
            v: 0,
        },
    );
    assert_eq!(err_code(&fx, WC).as_deref(), Some("gone"));
    let wrong_shard = GameHandle { shard: 9, ..h2 };
    let fx = core.step(6_100, mv(WC, wrong_shard, "e2e4", 6_100));
    assert_eq!(err_code(&fx, WC).as_deref(), Some("gone"));
}

#[test]
fn finished_game_still_answers_full_until_evicted() {
    let mut core = ShardCore::new(ShardConfig::default());
    let h = new_game(&mut core, 1, 18_000, 0);
    core.step(10, act(WC, h, Action::Abort));
    let fx = core.step(
        20,
        Input::Subscribe {
            conn: S1,
            game_id: 1,
            user: None,
            guest: false,
        },
    );
    let full = &frames_to(&fx, S1)[0];
    assert_eq!(
        (full["t"].as_str(), full["d"]["st"].as_str()),
        (Some("full"), Some("aborted"))
    );
    let fx = core.step(
        20,
        Input::Subscribe {
            conn: S1,
            game_id: 99,
            user: None,
            guest: false,
        },
    );
    assert_eq!(err_code(&fx, S1).as_deref(), Some("gone"));
}

#[test]
fn resync_always_answers_a_full() {
    let mut core = ShardCore::new(ShardConfig::default());
    let h = new_game(&mut core, 1, 18_000, 0);
    let t = play(&mut core, h, &OPENING, 10);
    for v in [0, 2, 99] {
        let fx = core.step(
            t,
            Input::Resync {
                conn: BC,
                game: h,
                v,
            },
        );
        let full = &frames_to(&fx, BC)[0];
        assert_eq!(full["t"], "full");
        assert_eq!(full["d"]["v"], 2);
        assert_eq!(full["d"]["moves"], "e2e4 e7e5");
        assert_eq!(full["d"]["g"], "00000001");
        assert_eq!(full["d"]["c"]["run"], "w");
        assert_eq!(full["d"]["w"]["u"], "alice");
        assert_eq!(fx.frames.len(), 1);
    }
    // A socket that never joined cannot ask.
    let fx = core.step(
        t,
        Input::Resync {
            conn: S1,
            game: h,
            v: 0,
        },
    );
    assert_eq!(err_code(&fx, S1).as_deref(), Some("gone"));
    assert_eq!(fx.metrics.resyncs, 0);
}

#[test]
fn spectators_are_capped_and_receive_the_same_frames() {
    let mut core = ShardCore::new(ShardConfig {
        max_spectators: 2,
        ..ShardConfig::default()
    });
    let h = new_game(&mut core, 1, 18_000, 0);
    for s in [S1, S2] {
        let fx = core.step(
            1,
            Input::Subscribe {
                conn: s,
                game_id: 1,
                user: None,
                guest: false,
            },
        );
        assert_eq!(kinds(&fx, s), ["full"]);
    }
    let fx = core.step(
        1,
        Input::Subscribe {
            conn: S3,
            game_id: 1,
            user: None,
            guest: false,
        },
    );
    assert_eq!(err_code(&fx, S3).as_deref(), Some("capacity"));
    assert_eq!(fx.metrics.spectator_refused, 1);
    // One encoded frame reaches players and spectators.
    let fx = core.step(2, mv(WC, h, "e2e4", 2));
    assert_eq!(fx.frames.len(), 1);
    let targets = fx.targets(fx.frames[0].to);
    assert_eq!(targets.len(), 4);
    for c in [WC, BC, S1, S2] {
        assert!(targets.contains(&c));
    }
    // A gone spectator frees a place and receives nothing more.
    core.step(3, Input::ConnGone { conn: S1 });
    let fx = core.step(
        4,
        Input::Subscribe {
            conn: S3,
            game_id: 1,
            user: None,
            guest: false,
        },
    );
    assert_eq!(kinds(&fx, S3), ["full"]);
    let fx = core.step(5, mv(BC, h, "e7e5", 5));
    assert!(!fx.targets(fx.frames[0].to).contains(&S1));
    core.step(6, Input::Unsubscribe { conn: S2, game: h });
    assert_eq!(core.view(h).unwrap().spectators, 1);
}

#[test]
fn drain_tells_everyone_once_and_shutdown_snapshots() {
    let mut core = ShardCore::new(ShardConfig::default());
    let h = new_game(&mut core, 1, 18_000, 0);
    new_game(&mut core, 2, 18_000, 0);
    core.step(
        1,
        Input::Subscribe {
            conn: S1,
            game_id: 1,
            user: None,
            guest: false,
        },
    );
    play(&mut core, h, &OPENING, 10);
    let fx = core.step(30, Input::Drain { after_ms: 1_500 });
    assert_eq!(fx.frames.len(), 1);
    let targets = fx.targets(fx.frames[0].to);
    assert_eq!(
        targets.len(),
        3,
        "white, black and the spectator, once each"
    );
    let v: Value = serde_json::from_slice(&fx.frames[0].bytes).unwrap();
    assert_eq!(
        (v["t"].as_str(), v["d"]["after_ms"].as_u64()),
        (Some("reconnect"), Some(1_500))
    );
    assert!(core.is_draining());
    let fx = core.step(31, Input::Shutdown);
    assert!(fx.shutdown);
    assert!(fx.snapshot.unwrap().wrapped);
    let snapshots = fx
        .journal
        .iter()
        .filter(|r| matches!(r, JournalRec::Snapshot(_)))
        .count();
    assert_eq!(snapshots, 2);
    assert!(
        fx.frames.is_empty(),
        "already draining: no second reconnect frame"
    );
}

fn pass_step(core: &mut ShardCore, limit: u32, begin: bool) -> Effects {
    core.step(0, Input::Snapshot { limit, begin })
}

#[test]
fn snapshot_pass_walks_the_slab_wraps_with_a_mark_and_restarts_only_on_begin() {
    let mut core = ShardCore::new(ShardConfig::default());
    for id in 1..=5 {
        new_game(&mut core, id, 18_000, 0);
    }
    let seq0 = core.journal_seq();
    let fx = pass_step(&mut core, 2, true);
    let p = fx.snapshot.unwrap();
    assert_eq!(
        (fx.journal.len(), p.pass, p.wrapped, p.failed),
        (2, 1, false, None)
    );
    let fx = pass_step(&mut core, 2, false);
    assert_eq!(fx.journal.len(), 2);
    let fx = pass_step(&mut core, 2, false);
    let p = fx.snapshot.unwrap();
    assert_eq!(fx.journal.len(), 1);
    assert!(p.wrapped);
    assert_eq!(
        p.seq_mark,
        seq0 + 5,
        "mark is the sequence after the pass's last record"
    );
    // Later moves raise the sequence but not the pass's mark; a wrapped pass emits nothing.
    let h1 = core.handle_of(1).unwrap();
    play(&mut core, h1, &OPENING, 10);
    let fx = pass_step(&mut core, 2, false);
    assert!(fx.journal.is_empty());
    assert_eq!(fx.snapshot.unwrap().seq_mark, seq0 + 5);
    // A new pass snapshots everything again, in slot order.
    let fx = pass_step(&mut core, 10, true);
    let ids: Vec<u64> = fx
        .journal
        .iter()
        .map(|r| match r {
            JournalRec::Snapshot(s) => s.game_id(),
            _ => 0,
        })
        .collect();
    assert_eq!(ids, [1, 2, 3, 4, 5]);
    let p = fx.snapshot.unwrap();
    assert_eq!((p.pass, p.wrapped), (2, true));
}

#[test]
fn a_capture_failure_fails_the_pass_instead_of_skipping_the_game() {
    let mut core = ShardCore::new(ShardConfig::default());
    new_game(&mut core, 1, 18_000, 0);
    let h2 = new_game(&mut core, 2, 18_000, 0);
    play(&mut core, h2, &OPENING, 10);
    // Corrupt the per-ply clock log of game 2 so that its snapshot cannot be captured.
    core.games[h2.key as usize].clk_cs.pop();
    let fx = pass_step(&mut core, 10, true);
    let p = fx.snapshot.unwrap();
    assert_eq!(p.failed, Some(2));
    assert!(!p.wrapped, "a failed pass never wraps");
    assert_eq!(
        fx.journal.len(),
        1,
        "game 1 was captured before the failure"
    );
    let fx = pass_step(&mut core, 10, false);
    assert!(fx.journal.is_empty());
    assert_eq!(fx.snapshot.unwrap().failed, Some(2));
    // A fresh pass fails the same way until the game is healthy again.
    core.games[h2.key as usize].clk_cs.push(6_000);
    let fx = pass_step(&mut core, 10, true);
    let p = fx.snapshot.unwrap();
    assert!(p.wrapped && p.failed.is_none());
}

#[test]
fn a_panic_aborts_only_the_game_being_handled() {
    let mut core = ShardCore::new(ShardConfig::default());
    let bad = new_game(&mut core, 1, 18_000, 0);
    let good = new_game(&mut core, 2, 18_000, 0);
    core.panic_on_game = Some(1);
    let fx = core.step(5, mv(WC, bad, "e2e4", 5));
    assert_eq!(fx.metrics.panics, 1);
    assert_eq!(fx.ended.len(), 1);
    assert_eq!(fx.ended[0].status, Status::Aborted);
    assert_eq!(frames_to(&fx, BC)[0]["d"]["st"], "aborted");
    assert!(core.view(bad).unwrap().finished);
    let fx = core.step(6, mv(WC, good, "e2e4", 6));
    assert_eq!(kinds(&fx, BC), ["move"]);
    let fx = core.step(
        7,
        Input::Resync {
            conn: WC,
            game: bad,
            v: 0,
        },
    );
    assert_eq!(frames_to(&fx, WC)[0]["d"]["st"], "aborted");
}

/// The players' `EndDurable` is queued with the `End` record itself: a panic later in the same
/// `finish` cannot leave them "playing", their first `End`'s commit frees them.
#[test]
fn end_durable_is_queued_with_the_end_record_before_a_panic_can_strike() {
    let mut core = ShardCore::new(ShardConfig::default());
    let h = new_game(&mut core, 1, 18_000, 0);
    core.cfg.panic_after_end_of.set(Some(1));
    let fx = core.step(5, act(WC, h, Action::Abort));
    assert_eq!(fx.metrics.panics, 1);
    let ends: Vec<usize> = fx
        .journal
        .iter()
        .enumerate()
        .filter_map(|(i, r)| matches!(r, JournalRec::End(_)).then_some(i))
        .collect();
    assert!(!ends.is_empty());
    // Marks count records since the core started: the game's `Create` was record 1.
    let first_end_mark = 2 + ends[0] as u64;
    assert!(
        fx.gated_notices.iter().any(|g| g.mark == first_end_mark
            && matches!(g.notice, Notice::EndDurable { game_id: 1, .. })),
        "{:?}",
        fx.gated_notices
    );
    assert!(core.view(h).unwrap().finished);
}

#[test]
fn heap_is_compacted_when_stale_entries_pile_up() {
    let mut core = ShardCore::new(ShardConfig::default());
    // An idle game whose first-move timer is the earliest deadline keeps the heap's head valid,
    // so the stale entries of the busy games cannot be dropped from the top.
    new_game(&mut core, 99, 18_000, 0);
    let handles: Vec<GameHandle> = (1..=40)
        .map(|id| new_game(&mut core, id, 18_000, 200))
        .collect();
    let rounds = [("e2e4", "e7e5"), ("g1f3", "b8c6"), ("f1c4", "g8f6")];
    let mut compactions = 0;
    let mut peak = 0;
    for (round, (a, b)) in rounds.into_iter().enumerate() {
        for i in 0..handles.len() {
            // A scrambled order keeps stale entries from always being at the heap's head.
            let h = handles[(i * 17 + round * 7) % handles.len()];
            let t = 10 + round as u64 * 100;
            compactions += core.step(t, mv(WC, h, a, t)).metrics.heap_compactions;
            compactions += core
                .step(t + 1, mv(BC, h, b, t + 1))
                .metrics
                .heap_compactions;
            peak = peak.max(core.heap_len());
        }
    }
    assert!(compactions >= 1);
    assert!(peak <= 2 * 41 + 64, "heap peaked at {peak}");
}

#[test]
fn shard_of_is_deterministic_and_spread() {
    let mut counts = [0u32; 32];
    for id in 0..32_000u64 {
        counts[shard_of(id * 977 + 13, 32) as usize] += 1;
    }
    assert_eq!(shard_of(12345, 32), shard_of(12345, 32));
    assert!(
        counts.iter().all(|&c| (800..1200).contains(&c)),
        "{counts:?}"
    );
    assert_eq!(shard_of(7, 1), 0);
    assert_eq!(shard_of(7, 0), 0);
}

#[test]
fn connection_events_for_unknown_or_evicted_sockets_are_harmless() {
    let mut core = ShardCore::new(ShardConfig::default());
    let h = new_game(&mut core, 1, 18_000, 0);
    core.step(1, Input::ConnGone { conn: S3 });
    core.step(2, act(WC, h, Action::Abort));
    core.step(3, Input::ConnGone { conn: WC });
    core.step(10_000, Input::Tick);
    assert_eq!(core.games_in_memory(), 0);
    core.step(10_001, Input::ConnBack { conn: WC });
    core.step(10_002, Input::ConnGone { conn: BC });
    assert!(core.conns.is_empty());
}

#[test]
fn restart_does_not_decide_a_game_by_abandonment_while_the_clock_is_paused() {
    let (tail, _) = four_ply_journal();
    let mut core = ShardCore::new(ShardConfig::default());
    let handle = recovered(&core.step(
        1_000,
        recover_input(header_only_snapshot(1, 6_000, 100), tail),
    ));
    // White is on move and absent; black returns 10 s after the restart and claims.
    let bc = ConnRef {
        idx: 8,
        generation: 1,
    };
    let fx = core.step(
        2_000,
        Input::Subscribe {
            conn: bc,
            game_id: 1,
            user: Some(BLACK_ID),
            guest: false,
        },
    );
    let presence = frames_to(&fx, bc)
        .into_iter()
        .find(|v| v["t"] == "presence")
        .unwrap();
    assert!(
        presence["d"].get("claim").is_none(),
        "no claim countdown while paused"
    );
    let fx = core.step(2_000, act(bc, handle, Action::ClaimAbandon));
    assert_eq!(err_code(&fx, bc).as_deref(), Some("paused"));
    let fx = core.step(3_900, act(bc, handle, Action::ClaimAbandon));
    assert_eq!(err_code(&fx, bc).as_deref(), Some("paused"));
    // The pause ends at 4000; the 10 s window of a bullet game starts there.
    let fx = core.step(4_000, Input::Tick);
    assert_eq!(
        core.view(handle).unwrap().clock.running(),
        Some(Color::White)
    );
    assert_eq!(frames_to(&fx, bc).last().unwrap()["t"], "clock");
    let fx = core.step(4_999, act(bc, handle, Action::ClaimAbandon));
    assert_eq!(err_code(&fx, bc).as_deref(), Some("claimearly"));
    let fx = core.step(5_000, Input::Tick);
    assert_eq!(frames_to(&fx, bc)[0]["d"]["claim"], 0);
    let fx = core.step(5_000, act(bc, handle, Action::ClaimAbandon));
    assert_eq!(frames_to(&fx, bc)[0]["d"]["st"], "abandon");
}

#[test]
fn stale_v_ignores_offers_and_presence() {
    let mut core = ShardCore::new(ShardConfig::default());
    let h = new_game(&mut core, 1, 18_000, 0);
    let t = play(&mut core, h, &OPENING, 10);
    // v is 2 after the two moves; an offer raises it to 3 without touching the position.
    core.step(t, act(WC, h, Action::DrawOffer));
    assert_eq!(core.view(h).unwrap().v, 3);
    let with_v = |v| {
        let Input::Move(mut m) = mv(WC, h, "g1f3", t + 1) else {
            unreachable!()
        };
        m.expected_v = Some(v);
        Input::Move(m)
    };
    // Black has not seen the offer yet in this scenario; white's own view is v = 3.
    let fx = core.step(t + 1, with_v(2));
    assert_eq!(
        kinds(&fx, WC),
        ["move"],
        "v of the last move is still current"
    );
    // Now v = 4 and the last move event is 4; a client still at 2 is stale, one ahead too.
    let fx = core.step(t + 2, mv(BC, h, "b8c6", t + 2));
    assert_eq!(kinds(&fx, BC).first().map(String::as_str), Some("move"));
    assert!(core.view(h).unwrap().v >= 5);
    let Input::Move(mut m) = mv(WC, h, "f1c4", t + 3) else {
        unreachable!()
    };
    m.expected_v = Some(2);
    let fx = core.step(t + 3, Input::Move(m));
    assert_eq!(err_code(&fx, WC).as_deref(), Some("stale"));
    m.expected_v = Some(1_000);
    let fx = core.step(t + 3, Input::Move(m));
    assert_eq!(err_code(&fx, WC).as_deref(), Some("stale"));
}

#[test]
fn end_frames_and_full_of_a_finished_game_wait_for_the_end_record() {
    let mut core = ShardCore::new(ShardConfig::default());
    let h = new_game(&mut core, 1, 18_000, 0);
    let t = play(&mut core, h, &OPENING, 10);
    let seq = core.journal_seq();
    let fx = core.step(t, act(WC, h, Action::Resign));
    let end_mark = core.journal_seq();
    assert_eq!(end_mark, seq + 1);
    assert!(matches!(fx.journal.last(), Some(JournalRec::End(_))));
    assert_eq!(fx.frames.len(), 1);
    assert_eq!(fx.frames[0].gate, Some(end_mark));
    let fx = core.step(
        t + 1,
        Input::Resync {
            conn: WC,
            game: h,
            v: 0,
        },
    );
    assert_eq!(
        fx.frames[0].gate,
        Some(end_mark),
        "a full reveals the result too"
    );
    // A live game's full is never gated.
    let h2 = new_game(&mut core, 2, 18_000, 0);
    let fx = core.step(
        t + 2,
        Input::Resync {
            conn: WC,
            game: h2,
            v: 0,
        },
    );
    assert_eq!(fx.frames[0].gate, None);
    // A game that ends on its mating move: the move is the ack, the end waits.
    let h3 = new_game(&mut core, 3, 18_000, 0);
    let t = play(&mut core, h3, &["f2f3", "e7e5", "g2g4"], 10);
    let fx = core.step(t, mv(BC, h3, "d8h4", t));
    assert_eq!(
        fx.frames
            .iter()
            .map(|f| f.gate.is_some())
            .collect::<Vec<_>>(),
        [false, true]
    );
}

#[test]
fn a_displaced_socket_is_told_and_an_away_socket_gets_its_own_code() {
    let mut core = ShardCore::new(ShardConfig::default());
    let h = new_game(&mut core, 1, 18_000, 0);
    let fresh = ConnRef {
        idx: 9,
        generation: 1,
    };
    let fx = core.step(
        5,
        Input::Subscribe {
            conn: fresh,
            game_id: 1,
            user: Some(WHITE_ID),
            guest: false,
        },
    );
    assert_eq!(err_code(&fx, WC).as_deref(), Some("displaced"));
    core.step(6, Input::ConnGone { conn: BC });
    let fx = core.step(
        7,
        Input::Resync {
            conn: BC,
            game: h,
            v: 0,
        },
    );
    assert_eq!(err_code(&fx, BC).as_deref(), Some("away"));
    let fx = core.step(8, mv(BC, h, "e7e5", 8));
    assert_eq!(err_code(&fx, BC).as_deref(), Some("away"));
    let fx = core.step(
        9,
        Input::Resync {
            conn: S3,
            game: h,
            v: 0,
        },
    );
    assert_eq!(err_code(&fx, S3).as_deref(), Some("gone"));
}

#[test]
fn fivefold_repetition_ends_the_game_and_threefold_can_be_claimed() {
    let shuffle = ["g1f3", "g8f6", "f3g1", "f6g8"];
    let mut core = ShardCore::new(ShardConfig::default());
    let h = new_game(&mut core, 1, 18_000, 0);
    let mut t = 10;
    for round in 0..2 {
        t = play(&mut core, h, &shuffle, t + round);
    }
    // The start position has now occurred three times.
    let fx = core.step(t, act(BC, h, Action::ClaimDraw));
    let end = &frames_to(&fx, WC)[0];
    assert_eq!(
        (end["d"]["st"].as_str(), end["d"]["res"].as_str()),
        (Some("repetition"), Some("1/2-1/2"))
    );

    let h2 = new_game(&mut core, 2, 18_000, 0);
    let fx = core.step(1, act(WC, h2, Action::ClaimDraw));
    assert_eq!(err_code(&fx, WC).as_deref(), Some("noclaim"));
    let mut t = 10;
    let mut last = Effects::default();
    for i in 0..16 {
        let conn = if i % 2 == 0 { WC } else { BC };
        last = core.step(t, mv(conn, h2, shuffle[i % 4], t));
        t += 10;
    }
    assert_eq!(
        kinds(&last, BC),
        ["move", "end"],
        "fivefold ends it automatically"
    );
    assert_eq!(last.ended[0].status, Status::Repetition);
}

#[test]
fn the_live_listing_holds_committed_unfinished_games_sorted_by_id() {
    let mut core = ShardCore::new(ShardConfig {
        wall_base_ms: 1_000,
        ..ShardConfig::default()
    });
    let h5 = new_game(&mut core, 5, 18_000, 200);
    assert_eq!(core.journal_seq(), 1);
    // The Create of game 5 is record 1, the Create of game 3 record 2.
    let fx = core.step(10, create_input(3, 6_000, 0));
    assert!(fx.journal.len() == 1);
    assert!(
        core.live_rows(0).is_empty(),
        "nothing is listed before its Create is committed"
    );
    let ids = |rows: &[LiveRow]| rows.iter().map(|r| r.id).collect::<Vec<_>>();
    assert_eq!(ids(&core.live_rows(1)), [5], "game 3 is still uncommitted");
    let rows = core.live_rows(2);
    assert_eq!(ids(&rows), [3, 5], "sorted by id");
    assert_eq!(
        (
            rows[1].white,
            rows[1].black,
            rows[1].initial_cs,
            rows[1].increment_cs
        ),
        (WHITE_ID, BLACK_ID, 18_000, 200)
    );
    assert!(rows[1].rated);
    assert_eq!((rows[0].ply, rows[0].last_move_unix_ms), (0, 1_000 + 100));
    // A move updates ply and the time of the last move (the receive stamp).
    core.step(40, mv(WC, h5, "e2e4", 40));
    let rows = core.live_rows(3);
    assert_eq!((rows[1].ply, rows[1].last_move_unix_ms), (1, 1_000 + 400));
    // A finished game drops out at once, even before its End is committed.
    core.step(45, mv(BC, h5, "e7e5", 45));
    core.step(50, act(WC, h5, Action::Resign));
    assert_eq!(ids(&core.live_rows(10)), [3]);
}

#[test]
fn a_recovered_game_is_listed_without_a_create_mark() {
    let mut core = ShardCore::new(ShardConfig::default());
    core.step(
        0,
        Input::Recover(Box::new(RecoverIn {
            snapshot: header_only_snapshot(9, 18_000, 0),
            tail: Vec::new(),
            white: player("w", None),
            black: player("b", None),
        })),
    );
    assert_eq!(core.live_rows(0).len(), 1);
}

fn gid_text(game_id: u64) -> String {
    String::from_utf8(GameId::new(game_id).unwrap().encode().to_vec()).unwrap()
}

#[test]
fn a_subscribe_miss_and_a_stale_handle_answer_gone_with_the_game_id() {
    let mut core = ShardCore::new(ShardConfig::default());
    let fx = core.step(
        0,
        Input::Subscribe {
            conn: S1,
            game_id: 9,
            user: None,
            guest: false,
        },
    );
    let frames = frames_to(&fx, S1);
    assert_eq!(frames.len(), 1);
    assert_eq!(
        (frames[0]["d"]["c"].as_str(), frames[0]["d"]["g"].as_str()),
        (Some("gone"), Some(gid_text(9).as_str()))
    );

    // A game that finished and left memory: its old handle is answered `gone` with its `g`.
    let h = new_game(&mut core, 1, 18_000, 0);
    core.step(1, act(WC, h, Action::Abort));
    core.step(1 + 6_000, Input::Tick);
    assert!(core.handle_of(1).is_none(), "evicted");
    for input in [
        mv(WC, h, "e2e4", 6_100),
        act(WC, h, Action::Resign),
        Input::Resync {
            conn: WC,
            game: h,
            v: 0,
        },
    ] {
        let fx = core.step(6_100, input);
        let frames = frames_to(&fx, WC);
        assert_eq!(frames.len(), 1);
        assert_eq!(
            (frames[0]["d"]["c"].as_str(), frames[0]["d"]["g"].as_str()),
            (Some("gone"), Some(gid_text(1).as_str()))
        );
    }
}

#[test]
fn a_subscribe_miss_is_a_notice_when_the_archive_answers() {
    let mut core = ShardCore::new(ShardConfig {
        sub_miss_notice: true,
        ..ShardConfig::default()
    });
    let fx = core.step(
        0,
        Input::Subscribe {
            conn: S1,
            game_id: 9,
            user: None,
            guest: false,
        },
    );
    assert!(fx.frames.is_empty(), "the answer is the archive's");
    assert!(matches!(
        fx.notices.as_slice(),
        [Notice::SubMiss { conn, game_id: 9 }] if *conn == S1
    ));
}

#[test]
fn a_draining_shard_refuses_every_game_command_with_busy_and_the_game_id() {
    let mut core = ShardCore::new(ShardConfig::default());
    let h = new_game(&mut core, 1, 18_000, 0);
    let t = play(&mut core, h, &OPENING, 10);
    core.step(t, act(WC, h, Action::DrawOffer));
    let seq = core.journal_seq();
    core.step(t + 1, Input::Drain { after_ms: 100 });

    let commands = [
        (BC, act(BC, h, Action::DrawAccept)),
        (WC, mv(WC, h, "d2d4", t + 2)),
        (WC, act(WC, h, Action::Resign)),
        (WC, act(WC, h, Action::DrawDecline)),
        (WC, act(WC, h, Action::ClaimDraw)),
        (WC, act(WC, h, Action::ClaimAbandon)),
        (WC, act(WC, h, Action::Abort)),
        (WC, act(WC, h, Action::Flag)),
    ];
    // Even a flag claim and a claim against a clock that long ran out.
    let late = t + 40_000;
    for (conn, input) in commands {
        let fx = core.step(late, input);
        let fx_tick = core.step(late, Input::Tick);
        let frames: Vec<Value> = frames_to(&fx, conn)
            .into_iter()
            .chain(frames_to(&fx_tick, conn))
            .collect();
        assert_eq!(frames.len(), 1, "{frames:?}");
        assert_eq!(
            (frames[0]["d"]["c"].as_str(), frames[0]["d"]["g"].as_str()),
            (Some("busy"), Some(gid_text(1).as_str()))
        );
        assert!(fx.journal.is_empty() && fx_tick.journal.is_empty());
    }
    assert_eq!(core.journal_seq(), seq, "nothing was journaled");
    let view = core.view(h).unwrap();
    assert!(!view.finished);
    assert_eq!(view.game.draw_offer(), Some(Color::White), "offer stays");
}

#[test]
fn a_draining_shard_does_not_fire_flag_first_move_or_abandon_deadlines() {
    let mut core = ShardCore::new(ShardConfig::default());
    // One game under way (the flag and abandon timers run) and one that nobody has moved in.
    let started = new_game(&mut core, 1, 18_000, 0);
    let t = play(&mut core, started, &OPENING, 10);
    let fresh = new_game(&mut core, 2, 18_000, 0);
    core.step(t, Input::Drain { after_ms: 0 });
    // The black player's socket drops during the drain: its abandon window starts.
    core.step(t + 1, Input::ConnGone { conn: BC });

    // Well past the flag deadline (5 min), the abandon window and the 30 s first-move window.
    let late = t + 100_000;
    let fx = core.step(late, Input::Tick);
    assert!(fx.ended.is_empty() && fx.journal.is_empty(), "no result");
    assert!(
        !fx.frames
            .iter()
            .any(|f| std::str::from_utf8(&f.bytes).is_ok_and(|s| s.contains("\"end\""))),
        "no end frame"
    );
    assert!(!core.view(started).unwrap().finished);
    assert!(!core.view(fresh).unwrap().finished);
    assert!(core.view(started).unwrap().clock.running().is_some());
    assert_eq!(fx.next_wake, None, "nothing is armed");

    // The snapshot holds the clocks of the last journaled move, not the time that passed.
    let before = {
        let v = core.view(started).unwrap();
        (
            v.clock.remaining(Color::White),
            v.clock.remaining(Color::Black),
        )
    };
    let fx = core.step(late + 1, Input::Shutdown);
    let snaps: Vec<_> = fx
        .journal
        .iter()
        .filter_map(|r| match r {
            JournalRec::Snapshot(s) if s.header.game_id == 1 => Some(s.clone()),
            _ => None,
        })
        .collect();
    assert_eq!(snaps.len(), 1);
    let snap = &snaps[0];
    assert_eq!(snap.clk_cs.len(), 2);
    assert_eq!(
        (
            i32::try_from(snap.white_cs).unwrap(),
            i32::try_from(snap.black_cs).unwrap()
        ),
        before
    );
    assert_eq!(snap.white_cs, snap.clk_cs[0]);
    assert_eq!(snap.black_cs, snap.clk_cs[1]);
    assert_eq!(snap.status, Status::Started);
}

#[test]
fn a_draining_shard_leaves_a_recovered_clock_paused_when_the_side_to_move_subscribes() {
    let (tail, _) = four_ply_journal();
    let mut core = ShardCore::new(ShardConfig::default());
    let handle = recovered(&core.step(0, recover_input(header_only_snapshot(1, 6_000, 100), tail)));
    core.step(5, Input::Drain { after_ms: 0 });
    let fx = core.step(
        6,
        Input::Subscribe {
            conn: WC,
            game_id: 1,
            user: Some(WHITE_ID),
            guest: false,
        },
    );
    assert_eq!(kinds(&fx, WC), ["full", "presence"]);
    assert_eq!(core.view(handle).unwrap().clock.running(), None);
    // The 30 s pause does not end it either.
    core.step(5_000, Input::Tick);
    assert_eq!(core.view(handle).unwrap().clock.running(), None);
}

#[test]
fn a_drain_ends_a_game_whose_clock_ran_out_and_freezes_the_others() {
    let mut core = ShardCore::new(ShardConfig::default());
    let short = new_game(&mut core, 1, 1_000, 0);
    let long = new_game(&mut core, 2, 18_000, 0);
    let t = play(&mut core, short, &OPENING, 10);
    play(&mut core, long, &OPENING, 10);
    // White is on move; its deadline has passed but its flag timer (5 cs later) has not fired.
    let deadline = core.view(short).unwrap().clock.flag_deadline_cs().unwrap();
    assert!(deadline > t);
    let now = deadline + 1;
    let fx = core.step(now, Input::Drain { after_ms: 100 });
    assert_eq!(fx.ended.len(), 1);
    assert_eq!(fx.ended[0].status, Status::OutOfTime);
    assert_eq!(fx.ended[0].outcome, Outcome::Black);
    let kinds = kinds(&fx, WC);
    assert_eq!(
        kinds,
        ["end", "reconnect"],
        "the result goes out before the drain frame"
    );
    assert!(core.view(short).unwrap().finished);
    assert!(!core.view(long).unwrap().finished);
    // The other game is frozen: later in time it is still running.
    let fx = core.step(now + 100_000, Input::Tick);
    assert!(fx.ended.is_empty());
    assert!(!core.view(long).unwrap().finished);
}

#[test]
fn a_drain_answers_a_queued_flag_claim_before_it_freezes() {
    let mut core = ShardCore::new(ShardConfig::default());
    let h = new_game(&mut core, 1, 1_000, 0);
    play(&mut core, h, &OPENING, 10);
    let deadline = core.view(h).unwrap().clock.flag_deadline_cs().unwrap();
    // Black claims the flag once it is due; the claim waits for the next tick, the drain comes first.
    let due = deadline + 10;
    core.step(due, act(BC, h, Action::Flag));
    let fx = core.step(due, Input::Drain { after_ms: 0 });
    assert_eq!(fx.ended.len(), 1);
    assert_eq!(fx.ended[0].status, Status::OutOfTime);
    assert!(err_code(&fx, BC).is_none());
}

// ---- guests and the cached `full` ------------------------------------------------------------

fn guest(idx: u32) -> ConnRef {
    ConnRef {
        idx: 1_000 + idx,
        generation: 1,
    }
}

fn guest_sub(conn: ConnRef, game_id: u64) -> Input {
    Input::Subscribe {
        conn,
        game_id,
        user: None,
        guest: true,
    }
}

fn spec_sub(conn: ConnRef, game_id: u64) -> Input {
    Input::Subscribe {
        conn,
        game_id,
        user: None,
        guest: false,
    }
}

/// The one `full` frame of the step addressed to `conn`, as sent.
fn full_bytes(fx: &Effects, conn: ConnRef) -> Bytes {
    let fulls: Vec<&Frame> = fx
        .frames
        .iter()
        .filter(|f| fx.targets(f.to).contains(&conn) && f.bytes.starts_with(b"{\"t\":\"full\""))
        .collect();
    assert_eq!(fulls.len(), 1, "one full for {conn:?}");
    fulls[0].bytes.clone()
}

fn spec_of(bytes: &Bytes) -> u64 {
    let v: Value = serde_json::from_slice(bytes).unwrap();
    v["d"]["spec"].as_u64().unwrap()
}

fn bound(fx: &Effects) -> bool {
    fx.notices.iter().any(|n| matches!(n, Notice::Bound { .. }))
}

/// The step answered `conn`'s `sub` of `game_id` without a seat ([`Notice::SubRefused`]).
fn released(fx: &Effects, conn: ConnRef, game_id: u64) -> bool {
    fx.notices.iter().any(
        |n| matches!(n, Notice::SubRefused { conn: c, game_id: g } if *c == conn && *g == game_id),
    )
}

#[test]
fn guests_count_in_spec_have_their_own_cap_and_unsub_frees_the_seat() {
    let mut core = ShardCore::new(ShardConfig {
        max_spectators: 1,
        max_guests_per_game: 2,
        ..ShardConfig::default()
    });
    let h = new_game(&mut core, 1, 18_000, 0);
    // Each join 1 s apart, so no cached `full` hides the count.
    let fx = core.step(100, guest_sub(guest(1), 1));
    assert_eq!(spec_of(&full_bytes(&fx, guest(1))), 1);
    assert!(bound(&fx));
    let fx = core.step(200, guest_sub(guest(2), 1));
    assert_eq!(spec_of(&full_bytes(&fx, guest(2))), 2);
    let fx = core.step(300, guest_sub(guest(3), 1));
    assert_eq!(err_code(&fx, guest(3)).as_deref(), Some("capacity"));
    assert_eq!(frames_to(&fx, guest(3))[0]["d"]["g"], "00000001");
    assert_eq!(
        (fx.metrics.guests_refused, fx.metrics.spectator_refused),
        (1, 0)
    );
    assert!(!bound(&fx));
    assert!(
        released(&fx, guest(3), 1),
        "the socket's slot is free again"
    );
    // Logged-in spectators have their own seats.
    let fx = core.step(400, spec_sub(S1, 1));
    assert_eq!(spec_of(&full_bytes(&fx, S1)), 3);
    let fx = core.step(400, spec_sub(S2, 1));
    assert_eq!(err_code(&fx, S2).as_deref(), Some("capacity"));
    assert_eq!(fx.metrics.spectator_refused, 1);
    assert!(released(&fx, S2, 1));
    let view = core.view(h).unwrap();
    assert_eq!((view.spectators, view.guests), (3, 2));

    // Guests watch like spectators: the moves reach them.
    let fx = core.step(500, mv(WC, h, "e2e4", 500));
    for conn in [guest(1), guest(2), S1] {
        assert_eq!(kinds(&fx, conn), ["move"]);
    }
    assert!(kinds(&fx, guest(3)).is_empty());

    // `unsub` frees the guest seat, also when the socket forgot the handle.
    core.step(
        600,
        Input::Unsubscribe {
            conn: guest(1),
            game: h,
        },
    );
    assert_eq!(core.view(h).unwrap().guests, 1);
    let fx = core.step(700, guest_sub(guest(3), 1));
    assert_eq!(spec_of(&full_bytes(&fx, guest(3))), 3);
    core.step(
        800,
        Input::UnsubscribeId {
            conn: guest(2),
            game_id: 1,
        },
    );
    core.step(800, Input::ConnGone { conn: guest(3) });
    assert_eq!(core.view(h).unwrap().guests, 0);
}

#[test]
fn a_guest_never_becomes_a_player() {
    let mut core = ShardCore::new(ShardConfig::default());
    let h = new_game(&mut core, 1, 18_000, 0);
    let fx = core.step(
        100,
        Input::Subscribe {
            conn: guest(1),
            game_id: 1,
            user: Some(WHITE_ID),
            guest: true,
        },
    );
    assert_eq!(kinds(&fx, guest(1)), ["full"]);
    assert!(frames_to(&fx, WC).is_empty(), "the player is not displaced");
    let view = core.view(h).unwrap();
    assert_eq!((view.conns, view.guests), ([Some(WC), Some(BC)], 1));
    let fx = core.step(200, mv(guest(1), h, "e2e4", 200));
    assert_eq!(err_code(&fx, guest(1)).as_deref(), Some("notplayer"));
}

#[test]
fn a_guest_may_watch_rated_games_only() {
    let mut core = ShardCore::new(ShardConfig::default());
    let mut casual = header(1, 18_000, 0);
    casual.rated = false;
    let h = created(&core.step(
        0,
        Input::CreateGame(Box::new(CreateGame {
            header: casual,
            white: player("alice", Some(WC)),
            black: player("bob", Some(BC)),
        })),
    ));
    let fx = core.step(100, guest_sub(guest(1), 1));
    let frames = frames_to(&fx, guest(1));
    assert_eq!(frames.len(), 1);
    assert_eq!(
        (frames[0]["d"]["c"].as_str(), frames[0]["d"]["g"].as_str()),
        (Some("private"), Some("00000001"))
    );
    assert!(!bound(&fx));
    assert!(released(&fx, guest(1), 1));
    assert_eq!(core.view(h).unwrap().spectators, 0);
    // A logged-in spectator may watch it.
    let fx = core.step(100, spec_sub(S1, 1));
    assert_eq!(kinds(&fx, S1), ["full"]);
}

#[test]
fn a_guest_sub_of_a_game_not_held_is_gone_without_an_archive_lookup() {
    let mut core = ShardCore::new(ShardConfig {
        sub_miss_notice: true,
        ..ShardConfig::default()
    });
    let fx = core.step(0, guest_sub(guest(1), 77));
    let frames = frames_to(&fx, guest(1));
    assert_eq!(
        (frames[0]["d"]["c"].as_str(), frames[0]["d"]["g"].as_str()),
        (
            Some("gone"),
            std::str::from_utf8(&GameId::new(77).unwrap().encode()).ok()
        )
    );
    assert!(
        matches!(
            fx.notices[..],
            [Notice::SubRefused { conn, game_id: 77 }] if conn == guest(1)
        ),
        "no SubMiss, the slot is released: {:?}",
        fx.notices
    );
    // A logged-in socket still goes to the archive answer.
    let fx = core.step(0, spec_sub(S1, 77));
    assert!(fx.frames.is_empty());
    assert!(matches!(
        fx.notices[..],
        [Notice::SubMiss { game_id: 77, .. }]
    ));
}

#[test]
fn a_join_storm_shares_one_encoded_full_until_the_next_event_or_a_second() {
    let mut core = ShardCore::new(ShardConfig::default());
    let h = new_game(&mut core, 1, 18_000, 0);
    play(&mut core, h, &OPENING, 10);
    let first = full_bytes(&core.step(50, guest_sub(guest(1), 1)), guest(1));
    for i in 2..=5 {
        let again = full_bytes(
            &core.step(50 + u64::from(i), guest_sub(guest(i), 1)),
            guest(i),
        );
        assert_eq!(
            again.as_ptr(),
            first.as_ptr(),
            "the same allocation is shared"
        );
    }
    // An offer changes what `full` shows: the next join gets a new frame with it.
    core.step(60, act(WC, h, Action::DrawOffer));
    let offered = full_bytes(&core.step(60, guest_sub(guest(6), 1)), guest(6));
    assert_ne!(offered.as_ptr(), first.as_ptr());
    let v: Value = serde_json::from_slice(&offered).unwrap();
    assert_eq!(v["d"]["off"], "w", "{v}");
    assert_eq!(v["d"]["spec"], 6);
    // Presence: the black player's socket goes away.
    core.step(61, Input::ConnGone { conn: BC });
    let away = full_bytes(&core.step(61, guest_sub(guest(7), 1)), guest(7));
    let v: Value = serde_json::from_slice(&away).unwrap();
    assert_eq!(v["d"]["b"]["on"], false);
    // Without an event the frame is reused for less than a second, then made again.
    let same = full_bytes(
        &core.step(
            160,
            Input::Resync {
                conn: guest(1),
                game: h,
                v: 0,
            },
        ),
        guest(1),
    );
    assert_eq!(same.as_ptr(), away.as_ptr());
    let fresh = full_bytes(
        &core.step(
            161,
            Input::Resync {
                conn: guest(1),
                game: h,
                v: 0,
            },
        ),
        guest(1),
    );
    assert_ne!(fresh.as_ptr(), away.as_ptr());
    let v: Value = serde_json::from_slice(&fresh).unwrap();
    assert_eq!(v["d"]["c"]["ts"], 1_610);
}

/// Checks every `full` that would be served from the cache at `now` against a fresh encoding
/// of the current state at the instant the frame was made (with its `spec`, which may lag).
/// Returns how many caches were live.
fn check_full_caches(core: &ShardCore, now: u64) -> usize {
    let mut checked = 0;
    let mut buf = BytesMut::new();
    for (_, e) in &core.games {
        let Some(cache) = e.cached_full(now) else {
            continue;
        };
        let spec = u32::try_from(spec_of(&cache.bytes)).unwrap();
        let ts = core.cfg.wall_base_ms + cache.made_cs * 10;
        e.write_full(&mut buf, cache.made_cs, ts, spec);
        assert_eq!(
            std::str::from_utf8(&buf).unwrap(),
            std::str::from_utf8(&cache.bytes).unwrap(),
            "game {} would serve a stale full at {now}",
            e.header.game_id
        );
        buf.clear();
        checked += 1;
    }
    checked
}

/// The journaled moves of [`OPENING`] in game `game_id`, as a crash would leave them.
fn opening_tail(game_id: u64, initial_cs: u32, inc_cs: u32) -> Vec<MoveRec> {
    let mut live = ShardCore::new(ShardConfig::default());
    let h = new_game(&mut live, game_id, initial_cs, inc_cs);
    let mut tail = Vec::new();
    for (i, uci) in OPENING.iter().enumerate() {
        let conn = if i % 2 == 0 { WC } else { BC };
        let t = 10 * (i as u64 + 1);
        tail.extend(move_records(&live.step(t, mv(conn, h, uci, t))));
    }
    tail
}

/// Deterministic xorshift, so a failing seed replays.
struct Rng(u64);

impl Rng {
    fn below(&mut self, n: u64) -> u64 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        self.0 % n
    }
}

/// Knight moves that stay legal forever (until a repetition draw ends the game).
const SHUFFLE: [&str; 4] = ["g1f3", "g8f6", "f3g1", "f6g8"];

#[test]
fn a_cached_full_is_never_stale_after_any_event() {
    const GAMES: usize = 4;
    const STEPS: usize = 3_000;
    let mut served_from_cache = 0;
    let mut checked = 0;
    for seed in 1..=4u64 {
        let mut rng = Rng(0x9E37_79B9_7F4A_7C15 ^ seed);
        let mut core = ShardCore::new(ShardConfig {
            wall_base_ms: 1_700_000_000_000,
            evict_after_cs: 500,
            ..ShardConfig::default()
        });
        let mut next_id = 1u64;
        let mut now = 0u64;
        // A recovered game (paused clock, resumes when the side to move is back) and live ones.
        let mut handles = vec![recovered(&core.step(
            now,
            recover_input(
                header_only_snapshot(next_id, 30_000, 200),
                opening_tail(next_id, 30_000, 200),
            ),
        ))];
        while handles.len() < GAMES {
            next_id += 1;
            handles.push(created(&core.step(now, create_input(next_id, 30_000, 200))));
        }
        let watchers: Vec<ConnRef> = (0..6).map(guest).chain([S1, S2, S3]).collect();
        for _ in 0..STEPS {
            now += [0, 0, 0, 1, 7, 40, 99, 100, 250][rng.below(9) as usize];
            let slot = rng.below(GAMES as u64) as usize;
            if core.view(handles[slot]).is_none() {
                next_id += 1;
                handles[slot] = created(&core.step(now, create_input(next_id, 30_000, 200)));
            }
            let h = handles[slot];
            let player = if rng.below(2) == 0 { WC } else { BC };
            let watcher = watchers[rng.below(watchers.len() as u64) as usize];
            let input = match rng.below(16) {
                0..=2 => {
                    let ply = core.view(h).unwrap().game.ply() as usize;
                    let side = if ply.is_multiple_of(2) { WC } else { BC };
                    mv(side, h, SHUFFLE[ply % 4], now)
                }
                3 => act(player, h, Action::DrawOffer),
                4 => act(player, h, Action::DrawDecline),
                5 => Input::ConnGone { conn: player },
                6 => Input::ConnBack { conn: player },
                7 => Input::Subscribe {
                    conn: player,
                    game_id: h.game_id,
                    user: Some(if player == WC { WHITE_ID } else { BLACK_ID }),
                    guest: false,
                },
                8 | 9 => Input::Subscribe {
                    conn: watcher,
                    game_id: h.game_id,
                    user: None,
                    guest: watcher.idx >= 1_000,
                },
                10 => Input::Unsubscribe {
                    conn: watcher,
                    game: h,
                },
                11 => Input::Resync {
                    conn: if rng.below(2) == 0 { watcher } else { player },
                    game: h,
                    v: 0,
                },
                12 => Input::Tick,
                13 => act(player, h, Action::Flag),
                14 => act(player, h, Action::ClaimAbandon),
                _ => match rng.below(8) {
                    0 => act(player, h, Action::Resign),
                    1 => act(player, h, Action::DrawAccept),
                    2 => act(player, h, Action::Abort),
                    _ => Input::Tick,
                },
            };
            let before: Vec<Option<Bytes>> = core
                .games
                .iter()
                .map(|(_, e)| e.full_cache.as_ref().map(|c| c.bytes.clone()))
                .collect();
            let fx = core.step(now, input);
            served_from_cache += fx
                .frames
                .iter()
                .filter(|f| {
                    before
                        .iter()
                        .flatten()
                        .any(|b| b.as_ptr() == f.bytes.as_ptr())
                })
                .count();
            checked += check_full_caches(&core, now);
        }
    }
    assert!(checked > 1_000, "the caches were exercised: {checked}");
    assert!(served_from_cache > 100, "cache hits: {served_from_cache}");
}

#[test]
fn ended_games_carry_names_only_when_created_with_them_and_live_rows_show_players() {
    let mut core = ShardCore::new(ShardConfig::default());
    let h = new_game(&mut core, 1, 18_000, 0);
    let rows = core.live_rows(u64::MAX);
    assert_eq!(
        (
            &*rows[0].white_name,
            &*rows[0].black_name,
            rows[0].white_rating,
            rows[0].rated
        ),
        ("alice", "bob", 1500, true)
    );
    let fx = core.step(10, act(WC, h, Action::Abort));
    let names = fx.ended[0].names.as_ref().expect("names of a created game");
    assert_eq!((&*names[0], &*names[1]), ("alice", "bob"));

    let tail = opening_tail(2, 18_000, 0);
    let r = recovered(&core.step(20, recover_input(header_only_snapshot(2, 18_000, 0), tail)));
    let fx = core.step(30, act(BC, r, Action::Resign));
    assert!(
        fx.ended.is_empty(),
        "the recovered players are not connected yet"
    );
    core.step(
        30,
        Input::Subscribe {
            conn: BC,
            game_id: 2,
            user: Some(BLACK_ID),
            guest: false,
        },
    );
    let fx = core.step(40, act(BC, r, Action::Resign));
    assert_eq!(fx.ended.len(), 1);
    assert!(fx.ended[0].names.is_none(), "a recovered game has no names");
}

#[test]
fn a_cached_full_is_dropped_once_too_old_to_serve() {
    let mut core = ShardCore::new(ShardConfig::default());
    let h = new_game(&mut core, 1, 18_000, 0);
    let cached = |core: &ShardCore| core.games.iter().any(|(_, e)| e.full_cache.is_some());
    let fx = core.step(10, spec_sub(S1, h.game_id));
    let first = full_bytes(&fx, S1);
    assert!(cached(&core));
    assert!(
        fx.next_wake.is_some_and(|w| w <= 10 + FULL_CACHE_CS),
        "the shard wakes to drop it: {:?}",
        fx.next_wake
    );
    let fx = core.step(20, spec_sub(S2, h.game_id));
    assert_eq!(full_bytes(&fx, S2).as_ptr(), first.as_ptr(), "still served");
    core.step(10 + FULL_CACHE_CS - 1, Input::Tick);
    assert!(cached(&core));
    core.step(10 + FULL_CACHE_CS, Input::Tick);
    assert!(!cached(&core), "no stale frame kept per game");
    let fx = core.step(10 + FULL_CACHE_CS + 1, spec_sub(S3, h.game_id));
    assert_ne!(
        full_bytes(&fx, S3).as_ptr(),
        first.as_ptr(),
        "a fresh frame"
    );
    assert!(cached(&core));
}
