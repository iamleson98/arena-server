//! Packing, replay and legality sanity for `arena_core::game`.

use arena_core::game::{
    Cmd, Game, MoveError, ReplayError, format_uci, pack_move, parse_uci, unpack_move,
};
use shakmaty::fen::Fen;
use shakmaty::{CastlingMode, Chess, Position};

const START: &str = "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1";
const KIWIPETE: &str = "r3k2r/p1ppqpb1/bn2pnp1/3PN3/1p2P3/2N2Q1p/PPPBBPPP/R3K2R w KQkq - 0 1";
const POSITION3: &str = "8/2p5/3p4/KP5r/1R3p1k/8/4P1P1/8 w - - 0 1";
const PROMOS: &str = "n1n5/PPPk4/8/8/8/8/4Kppp/5N1N b - - 0 1";
const EP: &str = "rnbqkbnr/ppp1p1pp/8/3pPp2/8/8/PPPP1PPP/RNBQKBNR w KQkq f6 0 3";
const CASTLE_BOTH: &str = "r3k2r/8/8/8/8/8/8/R3K2R b KQkq - 0 1";

fn pos(fen: &str) -> Chess {
    let f: Fen = fen.parse().unwrap();
    f.into_position(CastlingMode::Standard).unwrap()
}

fn perft(g: &Game, depth: u32) -> u64 {
    let moves = g.legal_moves();
    if depth == 1 {
        return moves.len() as u64;
    }
    moves
        .into_iter()
        .map(|packed| {
            let mut next = g.clone();
            let by = next.turn();
            next.apply(Cmd::Move { by, packed }).unwrap();
            perft(&next, depth - 1)
        })
        .sum()
}

#[test]
fn perft_through_the_game_api() {
    for (fen, counts) in [
        (START, [20, 400, 8902]),
        (KIWIPETE, [48, 2039, 97862]),
        (POSITION3, [14, 191, 2812]),
    ] {
        let g = Game::from_fen(fen).unwrap();
        for (i, expected) in counts.iter().enumerate() {
            assert_eq!(perft(&g, i as u32 + 1), *expected, "{fen} depth {}", i + 1);
        }
    }
}

#[test]
fn pack_round_trips_every_legal_move() {
    for fen in [START, KIWIPETE, POSITION3, PROMOS, EP, CASTLE_BOTH] {
        let p = pos(fen);
        let legal = p.legal_moves();
        assert!(!legal.is_empty());
        for m in legal {
            let packed = pack_move(&m);
            assert_eq!(packed & 0x8000, 0);
            assert_eq!(unpack_move(&p, packed), Ok(m), "{fen} {m:?}");
            let uci = format_uci(packed).unwrap();
            assert_eq!(parse_uci(&p, &uci), Ok(packed), "{fen} {uci}");
        }
    }
}

#[test]
fn castling_ep_and_promotion_spellings() {
    let p = pos(CASTLE_BOTH);
    assert_eq!(format_uci(parse_uci(&p, "e8g8").unwrap()).unwrap(), "e8g8");
    assert_eq!(format_uci(parse_uci(&p, "e8c8").unwrap()).unwrap(), "e8c8");
    // king takes own rook is accepted and canonicalised
    assert_eq!(parse_uci(&p, "e8h8"), parse_uci(&p, "e8g8"));
    let p = pos(EP);
    assert_eq!(format_uci(parse_uci(&p, "e5f6").unwrap()).unwrap(), "e5f6");
    let p = pos(PROMOS);
    for suffix in ["n", "b", "r", "q"] {
        let uci = format!("g2g1{suffix}");
        assert_eq!(format_uci(parse_uci(&p, &uci).unwrap()).unwrap(), uci);
    }
    assert_eq!(parse_uci(&p, "g2g1"), Err(MoveError::Illegal));
    assert_eq!(parse_uci(&p, "g2g1k"), Err(MoveError::Illegal));
}

#[test]
fn malformed_and_illegal_packed_moves() {
    let p = Chess::default();
    assert_eq!(unpack_move(&p, 0), Err(MoveError::Malformed));
    assert_eq!(
        unpack_move(&p, 0x8000 | 12 | (28 << 6)),
        Err(MoveError::Malformed)
    );
    assert_eq!(
        unpack_move(&p, 12 | (28 << 6) | (5 << 12)),
        Err(MoveError::Malformed)
    );
    assert_eq!(unpack_move(&p, 12 | (36 << 6)), Err(MoveError::Illegal));
    assert_eq!(format_uci(0), Err(MoveError::Malformed));
    assert_eq!(parse_uci(&p, "zz"), Err(MoveError::BadUci));
}

#[test]
fn from_moves_rebuilds_the_live_game() {
    let mut g = Game::new();
    for uci in "e2e4 e7e5 g1f3 b8c6 f1b5 a7a6 e1g1".split_whitespace() {
        let packed = parse_uci(g.position(), uci).unwrap();
        let by = g.turn();
        g.apply(Cmd::Move { by, packed }).unwrap();
    }
    let rebuilt = Game::from_moves(g.moves()).unwrap();
    assert_eq!(rebuilt.fen(), g.fen());
    assert_eq!(rebuilt.status(), g.status());
    assert_eq!(rebuilt.moves(), g.moves());
    assert_eq!(rebuilt.san_moves(), g.san_moves());
    assert_eq!(rebuilt.san_moves().last().map(String::as_str), Some("O-O"));
}

#[test]
fn replay_rejects_bad_journals() {
    let e4 = parse_uci(&Chess::default(), "e2e4").unwrap();
    let err = Game::from_moves(&[e4, e4]).unwrap_err();
    assert_eq!(err.index, 1);
    assert!(matches!(err, ReplayError { index: 1, .. }));
    let mate = {
        let mut g = Game::new();
        for uci in "f2f3 e7e5 g2g4 d8h4".split_whitespace() {
            let packed = parse_uci(g.position(), uci).unwrap();
            let by = g.turn();
            g.apply(Cmd::Move { by, packed }).unwrap();
        }
        g.moves().to_vec()
    };
    let mut extra = mate.clone();
    extra.push(e4);
    assert_eq!(Game::from_moves(&extra).unwrap_err().index, 4);
    assert!(Game::from_moves(&mate).unwrap().is_over());
}
