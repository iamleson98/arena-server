//! The verifier against ledgers and archives that are deliberately wrong: one test per
//! violation, each starting from a clean fixture that must pass.

use arena_bot::archive::{Archived, Chg, FeedItem, Metrics, RatingRow, RatingState};
use arena_bot::frames::{Frame, Side};
use arena_bot::ledger::{GameRec, Kill, Ledger, Rx, Violation, assign_epochs};
use arena_bot::verify::{Opts, ServerFacts, Verifier, VerifyReport};
use arena_core::glicko2::{Rating, Score, update_pair};

const GAME: &str = "0000000a";
const MOVES: [&str; 4] = ["f2f3", "e7e5", "g2g4", "d8h4"];
const END_MS: u64 = 1_900_000_000_000;
const T0: u64 = 1_800_000_000_000;

fn frame(json: String) -> Frame {
    serde_json::from_str(&json).unwrap()
}

fn rx(user: u64, epoch: u32, now_ms: u64) -> Rx {
    Rx {
        user,
        epoch,
        now_ms,
    }
}

fn full(g: &str, v: u32, moves: &str, c: (i64, i64), st: &str, res: &str) -> Frame {
    frame(format!(
        r#"{{"t":"full","d":{{"g":"{g}","v":{v},"rated":true,"w":{{"u":"p1","r":1500,"on":true}},"b":{{"u":"p2","r":1500,"on":true}},"moves":"{moves}","c":{{"w":{},"b":{},"init":18000,"inc":0,"run":null,"ts":1}},"st":"{st}","res":"{res}"}}}}"#,
        c.0, c.1
    ))
}

fn mv(g: &str, v: u32, uci: &str, c: (i64, i64)) -> Frame {
    frame(format!(
        r#"{{"t":"move","d":{{"g":"{g}","v":{v},"u":"{uci}","c":{{"w":{},"b":{}}},"ts":1}}}}"#,
        c.0, c.1
    ))
}

fn end(g: &str, v: u32, st: &str, res: &str, c: (i64, i64)) -> Frame {
    frame(format!(
        r#"{{"t":"end","d":{{"g":"{g}","v":{v},"st":"{st}","res":"{res}","c":{{"w":{},"b":{}}}}}}}"#,
        c.0, c.1
    ))
}

/// Clocks after each move of the fool's mate game.
const CLOCKS: [(i64, i64); 4] = [
    (17_990, 18_000),
    (17_990, 17_985),
    (17_980, 17_985),
    (17_980, 17_970),
];

/// Plays the fool's mate through a ledger as both players see it.
fn play(ledger: &mut Ledger, epoch: u32, t: u64) {
    for (user, side) in [(1, Side::White), (2, Side::Black)] {
        ledger.start(rx(user, epoch, t), GAME, side);
        ledger.frame(
            rx(user, epoch, t),
            &full(GAME, 0, "", (18_000, 18_000), "started", "*"),
        );
    }
    for (ply, uci) in MOVES.iter().enumerate() {
        let (mover, side) = if ply % 2 == 0 {
            (1, Side::White)
        } else {
            (2, Side::Black)
        };
        let at = t + 10 * ply as u64;
        ledger.sent_move(rx(mover, epoch, at), GAME, side, ply as u32, uci);
        for user in [1, 2] {
            ledger.frame(
                rx(user, epoch, at + 1),
                &mv(GAME, ply as u32 + 1, uci, CLOCKS[ply]),
            );
        }
    }
    for user in [1, 2] {
        ledger.frame(
            rx(user, epoch, t + 50),
            &end(GAME, 5, "mate", "0-1", CLOCKS[3]),
        );
    }
}

struct Fixture {
    rec: GameRec,
    arch: Option<Archived>,
    facts: ServerFacts,
    created: u64,
    online: Vec<Violation>,
}

fn seed() -> Rating {
    Rating {
        mu_display: 1500.0,
        ..Rating::initial()
    }
}

impl Fixture {
    fn clean() -> Self {
        let mut ledger = Ledger::new();
        play(&mut ledger, 0, T0);
        assert!(
            ledger.violations().0.is_empty(),
            "{:?}",
            ledger.violations()
        );
        let rec = ledger.drain().remove(0);
        let (uw, ub) = update_pair(&seed(), &seed(), Score::Loss, END_MS).unwrap();
        let chg = |u: &arena_core::glicko2::Update| Chg {
            before: u.change.before,
            rd: u.change.rd_before,
            delta: u.change.delta,
        };
        let arch = Archived {
            id: GAME.to_owned(),
            w: 1,
            b: 2,
            init_cs: 18_000,
            inc_cs: 0,
            rated: true,
            perf: 3,
            end_ms: END_MS,
            st: "mate".to_owned(),
            res: "0-1".to_owned(),
            plies: 4,
            seq: 1,
            rating: RatingState::Applied {
                w: chg(&uw),
                b: chg(&ub),
            },
            moves: MOVES.iter().map(|m| (*m).to_owned()).collect(),
            clk: vec![17_990, 17_985, 17_980, 17_970],
        };
        let mut facts = ServerFacts {
            feed: vec![FeedItem {
                id: GAME.to_owned(),
                seq: 1,
            }],
            live_games: 0,
            metrics: Metrics::parse(
                "arena_store_journal_age_ms 0\narena_store_quarantined_total 0\narena_game_panics_total 0\n",
            ),
            ..ServerFacts::default()
        };
        facts.ratings.insert(
            (1, 3),
            Some(RatingRow {
                rating: uw.new.display(),
                rd: uw.new.rd_display(),
                games: 1,
            }),
        );
        Self {
            rec,
            arch: Some(arch),
            facts,
            created: 1,
            online: Vec::new(),
        }
    }

    fn run(&self, kills: Vec<Kill>) -> VerifyReport {
        let mut verifier = Verifier::new(Opts::default(), kills);
        verifier.add(&self.rec, self.arch.as_ref());
        verifier.finish(
            &self.facts,
            (&self.online, self.online.len() as u64),
            self.created,
        )
    }

    fn kinds(&self) -> Vec<String> {
        self.run(Vec::new()).by_kind.keys().cloned().collect()
    }
}

fn hard(ms: u64) -> Kill {
    Kill::at(ms, false)
}

fn has(kinds: &[String], kind: &str) {
    assert!(
        kinds.iter().any(|k| k == kind),
        "expected {kind}, got {kinds:?}"
    );
}

#[test]
fn the_clean_fixture_passes() {
    let report = Fixture::clean().run(Vec::new());
    assert!(report.ok, "{:?}", report.violations);
    assert_eq!((report.games_checked, report.archived), (1, 1));
}

// ---- a: result and archive ---------------------------------------------------------

#[test]
fn a_game_that_ended_but_is_not_archived() {
    let mut f = Fixture::clean();
    f.arch = None;
    f.facts.feed.clear();
    has(&f.kinds(), "not-archived");
}

#[test]
fn a_different_result_in_the_archive() {
    let mut f = Fixture::clean();
    f.arch.as_mut().unwrap().res = "1-0".to_owned();
    has(&f.kinds(), "result-mismatch");
}

#[test]
fn a_different_status_in_the_archive() {
    let mut f = Fixture::clean();
    f.arch.as_mut().unwrap().st = "resign".to_owned();
    let kinds = f.kinds();
    has(&kinds, "result-mismatch");
    has(&kinds, "end-not-requested");
}

#[test]
fn the_wrong_players_in_the_archive() {
    let mut f = Fixture::clean();
    f.arch.as_mut().unwrap().w = 9;
    has(&f.kinds(), "players");
}

#[test]
fn a_game_twice_in_the_feed() {
    let mut f = Fixture::clean();
    f.facts.feed.push(FeedItem {
        id: GAME.to_owned(),
        seq: 2,
    });
    has(&f.kinds(), "feed-duplicate");
}

#[test]
fn a_gap_in_the_feed() {
    let mut f = Fixture::clean();
    f.facts.feed[0].seq = 3;
    f.arch.as_mut().unwrap().seq = 3;
    has(&f.kinds(), "feed-gap");
}

#[test]
fn an_archived_game_missing_from_the_feed() {
    let mut f = Fixture::clean();
    f.facts.feed.clear();
    has(&f.kinds(), "feed-missing");
}

#[test]
fn a_feed_entry_no_bot_knows() {
    let mut f = Fixture::clean();
    f.facts.feed.push(FeedItem {
        id: "0000000b".to_owned(),
        seq: 2,
    });
    f.created = 2;
    has(&f.kinds(), "unknown-game");
}

// ---- b: moves ------------------------------------------------------------------------

#[test]
fn an_acked_move_missing_from_the_archive() {
    let mut f = Fixture::clean();
    let arch = f.arch.as_mut().unwrap();
    arch.moves.truncate(3);
    arch.clk.truncate(3);
    arch.plies = 3;
    let kinds = f.kinds();
    has(&kinds, "acked-move-lost");
    has(&kinds, "moves-differ");
}

#[test]
fn an_acked_move_that_differs_in_the_archive() {
    let mut f = Fixture::clean();
    f.arch.as_mut().unwrap().moves[2] = "g2g3".to_owned();
    has(&f.kinds(), "acked-move-differs");
}

#[test]
fn an_archived_game_that_is_not_legal() {
    let mut f = Fixture::clean();
    f.arch.as_mut().unwrap().moves[1] = "e7e3".to_owned();
    has(&f.kinds(), "illegal-game");
}

#[test]
fn a_move_after_the_game_is_over() {
    let mut f = Fixture::clean();
    let arch = f.arch.as_mut().unwrap();
    arch.moves.push("a2a3".to_owned());
    arch.clk.push(1);
    arch.plies = 5;
    has(&f.kinds(), "illegal-game");
}

#[test]
fn a_mate_that_the_moves_do_not_make() {
    let mut f = Fixture::clean();
    f.rec.end = None;
    let arch = f.arch.as_mut().unwrap();
    arch.moves.truncate(2);
    arch.clk.truncate(2);
    arch.plies = 2;
    has(&f.kinds(), "replay-result");
}

#[test]
fn archived_clocks_that_are_not_the_acked_ones() {
    let mut f = Fixture::clean();
    f.arch.as_mut().unwrap().clk[1] = 17_000;
    has(&f.kinds(), "clock-mismatch");
}

#[test]
fn an_ack_nobody_sent() {
    let mut f = Fixture::clean();
    f.rec.sent.retain(|s| s.ply != 2);
    has(&f.kinds(), "ack-not-sent");
}

#[test]
fn lengths_that_disagree() {
    let mut f = Fixture::clean();
    f.arch.as_mut().unwrap().clk.pop();
    has(&f.kinds(), "lengths");
}

#[test]
fn the_loss_window_before_a_kill() {
    // The kill came 10 ms after the last ack: the move may be lost.
    let mut f = Fixture::clean();
    f.rec.end = None;
    let last_ack = f.rec.acks.iter().map(|a| a.first_ms).max().unwrap();
    let arch = f.arch.as_mut().unwrap();
    arch.moves.truncate(3);
    arch.clk.truncate(3);
    arch.plies = 3;
    arch.st = "resign".to_owned();
    arch.res = "1-0".to_owned();
    f.rec.actions.push(arena_bot::ledger::Action {
        side: Side::Black,
        kind: "resign".to_owned(),
        at_ms: 0,
    });
    let inside = f.run(vec![hard(last_ack + 10)]);
    assert!(
        !inside.by_kind.contains_key("acked-move-lost"),
        "{:?}",
        inside.violations
    );
    // 100 ms later it is not.
    let outside = f.run(vec![hard(last_ack + 100)]);
    assert!(
        outside.by_kind.contains_key("acked-move-lost"),
        "{:?}",
        outside.violations
    );
}

/// A kill signalled at `signal` that took effect at `death`; the verifier learns it from the
/// first socket close the bot saw.
fn killed(signal: u64, death: u64) -> Kill {
    Kill {
        death_ms: Some(death),
        ..Kill::at(signal, false)
    }
}

/// The fool's mate, run as a deferred-verify bot sees it when a server is killed from outside:
/// ply 2 is acked just before the real death (`first_clk` white clock), the connections drop,
/// the recovered server shows a `full` without it and acks the resent move with 17_980.
fn replayed_game(signal: u64, first_clk: i64) -> GameRec {
    let mut ledger = Ledger::new();
    for (user, side) in [(1, Side::White), (2, Side::Black)] {
        ledger.start(rx(user, 0, T0), GAME, side);
        ledger.frame(
            rx(user, 0, T0),
            &full(GAME, 0, "", (18_000, 18_000), "started", "*"),
        );
    }
    let send = |ledger: &mut Ledger, ply: usize, at: u64| {
        let (user, side) = if ply.is_multiple_of(2) {
            (1, Side::White)
        } else {
            (2, Side::Black)
        };
        ledger.sent_move(rx(user, 0, at), GAME, side, ply as u32, MOVES[ply]);
    };
    let ack = |ledger: &mut Ledger, ply: usize, at: u64, c: (i64, i64)| {
        for user in [1, 2] {
            ledger.frame(rx(user, 0, at), &mv(GAME, ply as u32 + 1, MOVES[ply], c));
        }
    };
    for (ply, clocks) in CLOCKS.iter().take(2).enumerate() {
        send(&mut ledger, ply, T0 + 10 * ply as u64);
        ack(&mut ledger, ply, T0 + 10 * ply as u64 + 1, *clocks);
    }
    send(&mut ledger, 2, signal + 2_640);
    ack(&mut ledger, 2, signal + 2_690, (first_clk, 17_985));
    for user in [1, 2] {
        ledger.connection_lost(user);
        ledger.frame(
            rx(user, 0, signal + 5_000),
            &full(GAME, 2, "f2f3 e7e5", (17_990, 17_985), "started", "*"),
        );
    }
    send(&mut ledger, 2, signal + 7_990);
    ack(&mut ledger, 2, signal + 8_000, CLOCKS[2]);
    send(&mut ledger, 3, signal + 8_050);
    ack(&mut ledger, 3, signal + 8_100, CLOCKS[3]);
    for user in [1, 2] {
        ledger.frame(
            rx(user, 0, signal + 8_150),
            &end(GAME, 5, "mate", "0-1", CLOCKS[3]),
        );
    }
    assert!(
        ledger.violations().0.is_empty(),
        "{:?}",
        ledger.violations()
    );
    ledger.drain().remove(0)
}

#[test]
fn a_move_replayed_after_a_late_death_is_checked_against_its_own_clock() {
    let signal = T0 + 1_000;
    let kill = killed(signal, signal + 2_700);
    let mut f = Fixture::clean();
    f.rec = replayed_game(signal, 17_982);
    assert_eq!(f.rec.acks.len(), 5, "the replayed frame is kept apart");
    assign_epochs(std::slice::from_mut(&mut f.rec), &[kill]);
    // The archive has the replayed move's clock: the pre-death frame is inside the loss window
    // before the real death, the post-recovery frame matches.
    let ok = f.run(vec![kill]);
    assert!(ok.violations.is_empty(), "{:?}", ok.violations);
    // The archive disagrees with the replayed frame: still a violation.
    f.arch.as_mut().unwrap().clk[2] = 17_970;
    let bad = f.run(vec![kill]);
    has(
        &bad.by_kind.keys().cloned().collect::<Vec<_>>(),
        "clock-mismatch",
    );
}

#[test]
fn the_loss_window_is_anchored_at_the_death_not_the_signal() {
    let mut f = Fixture::clean();
    f.rec.end = None;
    let last_ack = f.rec.acks.iter().map(|a| a.first_ms).max().unwrap();
    let arch = f.arch.as_mut().unwrap();
    arch.moves.truncate(3);
    arch.clk.truncate(3);
    arch.plies = 3;
    arch.st = "resign".to_owned();
    arch.res = "1-0".to_owned();
    f.rec.actions.push(arena_bot::ledger::Action {
        side: Side::Black,
        kind: "resign".to_owned(),
        at_ms: 0,
    });
    // Signalled 2.6 s before the last ack, dead 10 ms after it: the ack may be lost.
    let late = killed(last_ack - 2_600, last_ack + 10);
    let mut recs = [f.rec.clone()];
    assign_epochs(&mut recs, &[late]);
    f.rec = recs[0].clone();
    let inside = f.run(vec![late]);
    assert!(
        !inside.by_kind.contains_key("acked-move-lost"),
        "{:?}",
        inside.violations
    );
    // Dead a second after it: the ack was safe, so the loss is a violation.
    let early = killed(last_ack - 2_600, last_ack + 1_000);
    let mut recs = [f.rec.clone()];
    assign_epochs(&mut recs, &[early]);
    f.rec = recs[0].clone();
    let outside = f.run(vec![early]);
    assert!(
        outside.by_kind.contains_key("acked-move-lost"),
        "{:?}",
        outside.violations
    );
    // No close recorded: the signal time stands in, as before.
    let unbounded = Kill::at(last_ack - 50, false);
    let mut recs = [f.rec.clone()];
    assign_epochs(&mut recs, &[unbounded]);
    f.rec = recs[0].clone();
    let fallback = f.run(vec![unbounded]);
    assert!(
        fallback.by_kind.contains_key("acked-move-lost"),
        "{:?}",
        fallback.violations
    );
}

#[test]
fn a_graceful_stop_has_no_loss_window() {
    let mut f = Fixture::clean();
    f.rec.end = None;
    let last_ack = f.rec.acks.iter().map(|a| a.first_ms).max().unwrap();
    let arch = f.arch.as_mut().unwrap();
    arch.moves.truncate(3);
    arch.clk.truncate(3);
    arch.plies = 3;
    arch.st = "resign".to_owned();
    arch.res = "1-0".to_owned();
    f.rec.actions.push(arena_bot::ledger::Action {
        side: Side::Black,
        kind: "resign".to_owned(),
        at_ms: 0,
    });
    let graceful = f.run(vec![Kill::at(last_ack + 10, true)]);
    assert!(
        graceful.by_kind.contains_key("acked-move-lost"),
        "{:?}",
        graceful.violations
    );
}

// ---- c and d: the wire (the ledger checks every view as it reads) --------------------

fn online_kinds(build: impl FnOnce(&mut Ledger)) -> Vec<String> {
    let mut ledger = Ledger::new();
    build(&mut ledger);
    ledger
        .violations()
        .0
        .iter()
        .map(|v| v.kind.clone())
        .collect()
}

fn started(ledger: &mut Ledger) {
    ledger.start(rx(1, 0, T0), GAME, Side::White);
    ledger.frame(
        rx(1, 0, T0),
        &full(GAME, 0, "", (18_000, 18_000), "started", "*"),
    );
}

#[test]
fn a_second_end_in_one_view() {
    let kinds = online_kinds(|l| {
        play(l, 0, T0);
        l.frame(rx(1, 0, T0 + 99), &end(GAME, 6, "mate", "0-1", CLOCKS[3]));
    });
    has(&kinds, "frame-after-end");
}

#[test]
fn a_move_after_the_end() {
    let kinds = online_kinds(|l| {
        play(l, 0, T0);
        l.frame(rx(2, 0, T0 + 99), &mv(GAME, 6, "a2a3", CLOCKS[3]));
    });
    has(&kinds, "frame-after-end");
}

#[test]
fn v_that_goes_backwards() {
    let kinds = online_kinds(|l| {
        started(l);
        l.frame(rx(1, 0, T0 + 1), &mv(GAME, 1, "f2f3", CLOCKS[0]));
        l.frame(rx(1, 0, T0 + 2), &mv(GAME, 1, "e7e5", CLOCKS[1]));
    });
    has(&kinds, "v-not-increasing");
}

#[test]
fn a_skipped_v() {
    let kinds = online_kinds(|l| {
        started(l);
        l.frame(rx(1, 0, T0 + 1), &mv(GAME, 3, "f2f3", CLOCKS[0]));
    });
    has(&kinds, "v-gap");
}

#[test]
fn a_full_starts_a_new_baseline() {
    let kinds = online_kinds(|l| {
        started(l);
        l.frame(rx(1, 0, T0 + 1), &mv(GAME, 1, "f2f3", CLOCKS[0]));
        l.frame(
            rx(1, 1, T0 + 2),
            &full(GAME, 1, "f2f3", CLOCKS[0], "started", "*"),
        );
        l.frame(rx(1, 1, T0 + 3), &mv(GAME, 2, "e7e5", CLOCKS[1]));
    });
    assert!(kinds.is_empty(), "{kinds:?}");
}

#[test]
fn a_negative_clock() {
    let kinds = online_kinds(|l| {
        started(l);
        l.frame(rx(1, 0, T0 + 1), &mv(GAME, 1, "f2f3", (-5, 18_000)));
    });
    has(&kinds, "clock-negative");
}

#[test]
fn a_clock_that_grows_beyond_the_increment() {
    let kinds = online_kinds(|l| {
        started(l);
        l.frame(rx(1, 0, T0 + 1), &mv(GAME, 1, "f2f3", (18_500, 18_000)));
    });
    has(&kinds, "clock-increase");
}

#[test]
fn the_other_sides_clock_changing() {
    let kinds = online_kinds(|l| {
        started(l);
        l.frame(rx(1, 0, T0 + 1), &mv(GAME, 1, "f2f3", (17_990, 17_000)));
    });
    has(&kinds, "opponent-clock-changed");
}

#[test]
fn two_views_that_disagree_about_the_result() {
    let kinds = online_kinds(|l| {
        play(l, 0, T0);
        // A second game record where the other view saw a resignation instead.
        let mut other = Ledger::new();
        play(&mut other, 0, T0);
        l.frame(
            rx(3, 0, T0),
            &full(GAME, 4, "f2f3 e7e5 g2g4 d8h4", CLOCKS[3], "resign", "1-0"),
        );
    });
    has(&kinds, "views-disagree");
}

#[test]
fn views_that_announce_different_moves_in_one_run() {
    let kinds = online_kinds(|l| {
        started(l);
        l.start(rx(2, 0, T0), GAME, Side::Black);
        l.frame(
            rx(2, 0, T0),
            &full(GAME, 0, "", (18_000, 18_000), "started", "*"),
        );
        l.frame(rx(1, 0, T0 + 1), &mv(GAME, 1, "f2f3", CLOCKS[0]));
        l.frame(rx(2, 0, T0 + 1), &mv(GAME, 1, "e2e4", CLOCKS[0]));
    });
    has(&kinds, "ack-conflict");
}

// ---- e: ratings ------------------------------------------------------------------------

#[test]
fn a_rating_change_that_is_not_the_recomputed_one() {
    let mut f = Fixture::clean();
    if let RatingState::Applied { w, .. } = &mut f.arch.as_mut().unwrap().rating {
        w.delta += 3;
    }
    has(&f.kinds(), "rating-change");
}

#[test]
fn a_rated_game_without_a_rating_change() {
    let mut f = Fixture::clean();
    f.arch.as_mut().unwrap().rating = RatingState::Unrated;
    has(&f.kinds(), "rating-state");
}

#[test]
fn a_refused_rating_update() {
    let mut f = Fixture::clean();
    f.arch.as_mut().unwrap().rating = RatingState::Failed;
    has(&f.kinds(), "rating-failed");
}

#[test]
fn a_stored_rating_row_that_is_not_the_recomputed_one() {
    let mut f = Fixture::clean();
    if let Some(Some(row)) = f.facts.ratings.get_mut(&(1, 3)) {
        row.rating += 7;
    }
    has(&f.kinds(), "rating-row");
}

#[test]
fn a_rating_applied_twice_shows_in_the_games_count() {
    let mut f = Fixture::clean();
    if let Some(Some(row)) = f.facts.ratings.get_mut(&(1, 3)) {
        row.games = 2;
    }
    has(&f.kinds(), "rating-row");
}

// ---- f and g: accounting and the crash -------------------------------------------------

#[test]
fn a_game_the_server_does_not_account_for() {
    let mut f = Fixture::clean();
    f.created = 2;
    has(&f.kinds(), "count-mismatch");
}

#[test]
fn a_game_that_vanished() {
    let mut f = Fixture::clean();
    f.rec.end = None;
    f.arch = None;
    f.facts.feed.clear();
    let kinds = f.kinds();
    has(&kinds, "vanished");
    has(&kinds, "count-mismatch");
}

#[test]
fn a_game_that_was_live_at_the_kill_and_is_gone() {
    let mut f = Fixture::clean();
    f.rec.end = None;
    f.arch = None;
    f.facts.feed.clear();
    let report = f.run(vec![hard(T0 + 5)]);
    assert!(
        report.by_kind.contains_key("lost-after-crash"),
        "{:?}",
        report.violations
    );
}

#[test]
fn a_game_live_at_the_kill_that_ended_normally_is_reported_not_flagged() {
    let mut f = Fixture::clean();
    // Played in epoch 1, after a kill at T0 + 5: it was live at the kill.
    let mut ledger = Ledger::new();
    ledger.start(rx(1, 0, T0), GAME, Side::White);
    ledger.start(rx(2, 0, T0), GAME, Side::Black);
    play(&mut ledger, 1, T0 + 1_000);
    f.rec = ledger.drain().remove(0);
    f.rec.created_ms = T0;
    let report = f.run(vec![hard(T0 + 5)]);
    assert!(report.ok, "{:?}", report.violations);
    assert_eq!(report.live_at_kill_outcomes.get("mate"), Some(&1));
}

#[test]
fn games_the_server_could_not_recover() {
    let mut f = Fixture::clean();
    f.facts.metrics =
        Metrics::parse("arena_game_recover_aborted_total 2\narena_store_journal_age_ms 0\n");
    let report = f.run(vec![hard(T0 + 5)]);
    assert!(
        report.by_kind.contains_key("recover-aborted"),
        "{:?}",
        report.violations
    );
}

// ---- h: metrics --------------------------------------------------------------------------

fn with_metrics(text: &str) -> Vec<String> {
    let mut f = Fixture::clean();
    f.facts.metrics = Metrics::parse(text);
    f.kinds()
}

#[test]
fn a_quarantined_item() {
    has(
        &with_metrics("arena_store_quarantined_total 1\n"),
        "arena_store_quarantined_total",
    );
}

#[test]
fn a_panicked_game() {
    has(
        &with_metrics("arena_game_panics_total 1\n"),
        "arena_game_panics_total",
    );
}

#[test]
fn a_journal_that_is_behind() {
    has(
        &with_metrics("arena_store_journal_age_ms 900\n"),
        "journal-age",
    );
}

#[test]
fn a_rotation_that_is_stuck() {
    has(
        &with_metrics("arena_rotation_pending_seconds 90\n"),
        "rotation-pending",
    );
}

#[test]
fn no_metrics_at_all() {
    has(&with_metrics(""), "metrics-missing");
}

// ---- the ledger's online violations count even when not kept ---------------------------

#[test]
fn online_violations_fail_the_run() {
    let mut f = Fixture::clean();
    f.online.push(Violation::new('c', "v-gap", Some(GAME), "x"));
    let report = f.run(Vec::new());
    assert!(!report.ok);
    assert_eq!(report.by_check.get("c"), Some(&1));
}
