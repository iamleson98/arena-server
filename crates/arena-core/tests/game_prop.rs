//! Property tests: random legal playouts.

use arena_core::game::{Cmd, Game, format_uci, pack_move, unpack_move};
use proptest::prelude::*;

proptest! {
    #[test]
    fn random_playouts_replay_exactly(picks in proptest::collection::vec(any::<u16>(), 0..300)) {
        let mut g = Game::new();
        for pick in picks {
            if g.is_over() {
                break;
            }
            let legal = g.legal_moves();
            let packed = legal[usize::from(pick) % legal.len()];
            let m = unpack_move(g.position(), packed).unwrap();
            prop_assert_eq!(pack_move(&m), packed);
            prop_assert!(format_uci(packed).is_ok());
            let by = g.turn();
            g.apply(Cmd::Move { by, packed }).unwrap();
        }
        let rebuilt = Game::from_moves(g.moves()).unwrap();
        prop_assert_eq!(rebuilt.fen(), g.fen());
        prop_assert_eq!(rebuilt.status(), g.status());
        prop_assert_eq!(rebuilt.result(), g.result());
        prop_assert_eq!(rebuilt.san_moves().len(), g.moves().len());
        prop_assert!(g.pgn(&[], None).ends_with('\n'));
    }

    #[test]
    fn arbitrary_u16_never_panics(packed in any::<u16>()) {
        let g = Game::new();
        let _ = unpack_move(g.position(), packed);
        let _ = format_uci(packed);
        let mut g = g;
        let _ = g.apply(Cmd::Move { by: g.turn(), packed });
    }
}
