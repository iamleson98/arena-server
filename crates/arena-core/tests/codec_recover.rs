//! Snapshot capture and recovery: a game must be rebuildable from the snapshot alone.

use arena_core::clock::{Clock, ClockConfig};
use arena_core::codec::*;
use arena_core::game::{Cmd, Color, Game, parse_uci};
use proptest::prelude::*;

fn header() -> CreateRec {
    CreateRec {
        game_id: 42,
        white: 7,
        black: 9,
        initial_cs: 18_000,
        increment_cs: 200,
        rated: true,
        perf: 3,
        start_ms: 1_800_000_000_000,
        flags: 1,
        source_id: 5,
    }
}

/// Plays `ucis` on a game and a clock (white's first move at t = 1000, 300 cs per move), and
/// returns both plus the clock log.
fn play(ucis: &[&str]) -> (Game, Clock, Vec<u32>) {
    let mut game = Game::new();
    let mut clock = Clock::new(ClockConfig::new(18_000, 200));
    let mut log = Vec::new();
    let mut t = 1000;
    for uci in ucis {
        let by = game.turn();
        let packed = parse_uci(game.position(), uci).unwrap();
        game.apply(Cmd::Move { by, packed }).unwrap();
        let out = clock.on_move(by, t, None, None).unwrap();
        log.push(u32::try_from(out.remaining_after).unwrap());
        t += 300;
    }
    (game, clock, log)
}

const LINE: [&str; 8] = [
    "e2e4", "e7e5", "g1f3", "b8c6", "f1b5", "a7a6", "b5a4", "g8f6",
];

#[test]
fn snapshot_alone_rebuilds_game_and_clock() {
    let (game, clock, log) = play(&LINE);
    let snap = SnapshotRec::capture(&header(), &game, &log, &clock).unwrap();
    assert_eq!(
        snap.white_cs,
        u32::try_from(clock.remaining(Color::White)).unwrap()
    );
    assert_eq!(
        snap.black_cs,
        u32::try_from(clock.remaining(Color::Black)).unwrap()
    );
    let mut bytes = Vec::new();
    JournalRec::Snapshot(snap).encode(&mut bytes).unwrap();
    let JournalRec::Snapshot(back) = JournalRec::decode(&bytes).unwrap() else {
        panic!("not a snapshot")
    };
    let rec = recover(&back, &[]).unwrap();
    assert_eq!(rec.header, header());
    assert_eq!(rec.game.moves(), game.moves());
    assert_eq!(rec.game.fen(), game.fen());
    assert_eq!(rec.clk_cs, log);
    for color in [Color::White, Color::Black] {
        assert_eq!(rec.clock.remaining(color), clock.remaining(color));
    }
    assert_eq!(rec.clock.turn(), game.turn());
    assert_eq!(rec.clock.running(), None);
    assert_eq!(*rec.clock.config(), ClockConfig::new(18_000, 200));
}

#[test]
fn tail_moves_extend_the_snapshot_and_duplicates_are_skipped() {
    let (full, full_clock, full_log) = play(&LINE);
    let (half, half_clock, half_log) = play(&LINE[..4]);
    let snap = SnapshotRec::capture(&header(), &half, &half_log, &half_clock).unwrap();
    let tail: Vec<MoveRec> = (4..8)
        .map(|i| MoveRec {
            game_id: 42,
            ply: u32::try_from(i + 1).unwrap(),
            packed_move: full.moves()[i],
            clk_after_cs: full_log[i],
            recv_ms: 0,
        })
        .collect();
    // records at or below the snapshot ply are re-deliveries
    let mut with_dup = vec![MoveRec {
        ply: 4,
        ..tail[0].clone()
    }];
    with_dup.extend(tail.clone());
    let rec = recover(&snap, &with_dup).unwrap();
    assert_eq!(rec.game.moves(), full.moves());
    assert_eq!(rec.clk_cs, full_log);
    for color in [Color::White, Color::Black] {
        assert_eq!(rec.clock.remaining(color), full_clock.remaining(color));
    }
    assert_eq!(rec.clock.turn(), full.turn());
}

#[test]
fn recovered_clock_resumes_and_plays_on() {
    let (game, clock, log) = play(&LINE);
    let snap = SnapshotRec::capture(&header(), &game, &log, &clock).unwrap();
    let mut rec = recover(&snap, &[]).unwrap();
    rec.clock.resume(50_000);
    assert_eq!(rec.clock.running(), Some(rec.game.turn()));
    let out = rec
        .clock
        .on_move(rec.game.turn(), 50_100, None, None)
        .unwrap();
    assert!(!out.flagged);
}

#[test]
fn bad_tails_and_snapshots_are_errors() {
    let (game, clock, log) = play(&LINE[..4]);
    let snap = SnapshotRec::capture(&header(), &game, &log, &clock).unwrap();
    let rec = |ply: u32, game_id: u64, packed_move: u16| MoveRec {
        game_id,
        ply,
        packed_move,
        clk_after_cs: 100,
        recv_ms: 0,
    };
    let next = parse_uci(game.position(), "f1b5").unwrap();
    assert_eq!(
        recover(&snap, &[rec(6, 42, next)]).unwrap_err(),
        RecoverError::Gap {
            expected: 5,
            got: 6
        }
    );
    assert_eq!(
        recover(&snap, &[rec(5, 43, next)]).unwrap_err(),
        RecoverError::WrongGame
    );
    assert!(matches!(
        recover(&snap, &[rec(5, 42, 0x0041)]).unwrap_err(),
        RecoverError::Replay(_)
    ));
    let mut skewed = snap.clone();
    skewed.clk_cs.pop();
    assert_eq!(
        recover(&skewed, &[]).unwrap_err(),
        RecoverError::LengthMismatch
    );
    assert_eq!(
        SnapshotRec::capture(&header(), &game, &log[..2], &clock),
        Err(CodecError::LengthMismatch)
    );
}

#[test]
fn huge_stored_clocks_are_clamped_not_wrapped() {
    let mut snap = SnapshotRec::capture(
        &header(),
        &Game::new(),
        &[],
        &Clock::new(ClockConfig::new(1, 0)),
    )
    .unwrap();
    snap.white_cs = u32::MAX;
    snap.black_cs = u32::MAX;
    let rec = recover(&snap, &[]).unwrap();
    assert_eq!(rec.clock.remaining(Color::White), i32::MAX);
    assert_eq!(rec.clock.remaining(Color::Black), i32::MAX);
}

proptest! {
    #[test]
    fn recovery_is_prefix_independent(cut in 0usize..=8) {
        let (full, _, full_log) = play(&LINE);
        let (part, part_clock, part_log) = play(&LINE[..cut]);
        let snap = SnapshotRec::capture(&header(), &part, &part_log, &part_clock).unwrap();
        let tail: Vec<MoveRec> = (cut..8)
            .map(|i| MoveRec {
                game_id: 42,
                ply: u32::try_from(i + 1).unwrap(),
                packed_move: full.moves()[i],
                clk_after_cs: full_log[i],
                recv_ms: 0,
            })
            .collect();
        let rec = recover(&snap, &tail).unwrap();
        prop_assert_eq!(rec.game.moves(), full.moves());
        prop_assert_eq!(rec.clk_cs, full_log);
    }
}
