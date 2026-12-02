//! Micro-benchmark of the move path of the pure shard core (no sockets, no runtime).
//!
//! `cargo test --release -p arena-server --test bench_move -- --ignored --nocapture`
//!
//! It times `ShardCore::step_into` for legal `Move` inputs only (scripted games are generated
//! outside the timed region) with one reused `Effects`, and reports nanoseconds per move. It
//! does not count allocations: a counting allocator needs `unsafe`, which the workspace forbids.

use std::time::Instant;

use arena_core::codec::CreateRec;
use arena_core::game::{Cmd, Game};
use arena_server::shard::{
    ConnRef, CreateGame, Effects, GameHandle, Input, MoveIn, MoveSpec, Notice, PlayerInit,
    ShardConfig, ShardCore,
};

const GAMES: u64 = 2_000;
const PLIES: usize = 60;

fn script(seed: u64) -> Vec<u16> {
    let mut state = seed.wrapping_mul(0x9E37_79B9_7F4A_7C15) | 1;
    let mut game = Game::new();
    let mut moves = Vec::new();
    while moves.len() < PLIES && !game.is_over() {
        state ^= state << 13;
        state ^= state >> 7;
        state ^= state << 17;
        let legal = game.legal_moves();
        let packed = legal[(state % legal.len() as u64) as usize];
        let by = game.turn();
        game.apply(Cmd::Move { by, packed }).unwrap();
        moves.push(packed);
    }
    moves
}

#[test]
#[ignore = "benchmark: run with --release"]
fn move_path_time() {
    let mut core = ShardCore::new(ShardConfig::default());
    let mut fx = Effects::default();
    let (w, b) = (
        ConnRef {
            idx: 1,
            generation: 1,
        },
        ConnRef {
            idx: 2,
            generation: 1,
        },
    );
    let player = |name: &str, conn| PlayerInit {
        name: name.into(),
        rating: 1500,
        conn: Some(conn),
    };
    let mut handles: Vec<GameHandle> = Vec::new();
    for id in 1..=GAMES {
        fx.clear();
        core.step_into(
            0,
            Input::CreateGame(Box::new(CreateGame {
                header: CreateRec {
                    game_id: id,
                    white: 1,
                    black: 2,
                    initial_cs: 18_000,
                    increment_cs: 200,
                    rated: true,
                    perf: 1,
                    start_ms: 0,
                    flags: 0,
                    source_id: 0,
                },
                white: player("w", w),
                black: player("b", b),
            })),
            &mut fx,
        );
        handles.extend(fx.notices.iter().filter_map(|n| match n {
            Notice::Created { handle, .. } => Some(*handle),
            _ => None,
        }));
    }
    let scripts: Vec<Vec<u16>> = (0..GAMES).map(script).collect();
    let mut moves = 0u64;
    let mut frame_bytes = 0u64;
    let mut elapsed = std::time::Duration::ZERO;
    for ply in 0..PLIES {
        for (i, &handle) in handles.iter().enumerate() {
            let Some(&packed) = scripts[i].get(ply) else {
                continue;
            };
            let t = 100 + 20 * ply as u64;
            let input = Input::Move(MoveIn {
                conn: if ply % 2 == 0 { w } else { b },
                game: handle,
                mv: MoveSpec::Packed(packed),
                recv_cs: t,
                lag_claim_cs: Some(5),
                server_rtt_cs: Some(5),
                expected_v: None,
            });
            fx.clear();
            let start = Instant::now();
            core.step_into(t, input, &mut fx);
            elapsed += start.elapsed();
            moves += 1;
            frame_bytes += fx.frames.iter().map(|f| f.bytes.len() as u64).sum::<u64>();
            assert!(fx.notices.is_empty() && fx.metrics.err_frames == 0);
        }
    }
    eprintln!(
        "move path: {moves} moves over {GAMES} games, {:.0} ns/move, {:.0} bytes of frames per move (debug assertions {})",
        elapsed.as_nanos() as f64 / moves as f64,
        frame_bytes as f64 / moves as f64,
        if cfg!(debug_assertions) { "on" } else { "off" },
    );
}
