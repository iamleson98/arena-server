//! Terminations, offers and PGN for `arena_core::game`.

use arena_core::game::{Cmd, Color, Event, Game, GameError, GameResult, Reason, Status, parse_uci};

fn mv(g: &mut Game, uci: &str) -> Vec<Event> {
    let packed = parse_uci(g.position(), uci).unwrap_or_else(|e| panic!("{uci}: {e}"));
    let by = g.turn();
    g.apply(Cmd::Move { by, packed })
        .unwrap_or_else(|e| panic!("{uci}: {e}"))
}

fn play(g: &mut Game, line: &str) {
    for uci in line.split_whitespace() {
        mv(g, uci);
    }
}

fn ended(g: &Game, reason: Reason, result: GameResult) {
    assert_eq!(g.status(), Status::Ended(reason), "{}", g.fen());
    assert_eq!(g.result(), result);
}

const KR_V_K: &str = "8/8/4k3/8/8/4K3/8/R7 w - - ";

#[test]
fn checkmate_and_events() {
    let mut g = Game::new();
    play(&mut g, "f2f3 e7e5 g2g4");
    let ev = mv(&mut g, "d8h4");
    assert_eq!(ev.len(), 2);
    assert!(matches!(&ev[0], Event::MoveMade { ply: 4, san, .. } if san == "Qh4#"));
    assert_eq!(
        ev[1],
        Event::Ended {
            status: Status::Ended(Reason::Mate),
            result: GameResult::BlackWins
        }
    );
    ended(&g, Reason::Mate, GameResult::BlackWins);
    assert_eq!(g.v(), 5);
    assert_eq!(g.apply(Cmd::Resign(Color::White)), Err(GameError::GameOver));
}

#[test]
fn stalemate() {
    let mut g = Game::from_fen("k7/8/1K6/8/8/8/7Q/8 w - - 0 1").unwrap();
    mv(&mut g, "h2c7");
    ended(&g, Reason::Stalemate, GameResult::Draw);
}

#[test]
fn insufficient_material_combinations() {
    let drawn = [
        "8/8/4k3/8/8/4K3/8/8 w - - 0 1",
        "8/8/4k3/8/8/4K3/8/5B2 w - - 0 1",
        "8/8/4k3/8/8/4K3/8/5N2 w - - 0 1",
        "5b2/8/4k3/8/8/4K3/8/2B5 w - - 0 1",
    ];
    for fen in drawn {
        let g = Game::from_fen(fen).unwrap();
        ended(&g, Reason::Insufficient, GameResult::Draw);
    }
    for fen in [
        "8/8/4k3/8/8/4K3/8/4NN2 w - - 0 1",
        "2b5/8/4k3/8/8/4K3/8/2B5 w - - 0 1",
        "8/8/4k3/8/8/4K3/8/4NB2 w - - 0 1",
    ] {
        let g = Game::from_fen(fen).unwrap();
        assert_eq!(g.status(), Status::Started, "{fen}");
        assert!(g.can_mate(Color::White), "{fen}");
    }
}

#[test]
fn flag_is_draw_without_mating_material() {
    let mut g = Game::from_fen("8/8/4k3/8/8/4K3/8/r7 w - - 0 1").unwrap();
    assert!(g.can_mate(Color::Black) && !g.can_mate(Color::White));
    let mut lost = g.clone();
    lost.apply(Cmd::Flag {
        loser: Color::Black,
    })
    .unwrap();
    ended(&lost, Reason::Insufficient, GameResult::Draw);
    g.apply(Cmd::Flag {
        loser: Color::White,
    })
    .unwrap();
    ended(&g, Reason::OutOfTime, GameResult::BlackWins);
}

#[test]
fn threefold_is_claimable_and_fivefold_automatic() {
    let mut g = Game::new();
    play(&mut g, "g1f3 g8f6 f3g1 f6g8");
    assert_eq!(g.claimable(), None);
    assert_eq!(
        g.apply(Cmd::ClaimDraw(Color::White)),
        Err(GameError::NotClaimable)
    );
    play(&mut g, "g1f3 g8f6 f3g1 f6g8");
    assert_eq!(g.claimable(), Some(Reason::Repetition));
    // either player may claim, the one on move and the idle one
    let mut claimed = g.clone();
    claimed.apply(Cmd::ClaimDraw(Color::White)).unwrap();
    ended(&claimed, Reason::Repetition, GameResult::Draw);
    let mut idle = g.clone();
    idle.apply(Cmd::ClaimDraw(Color::Black)).unwrap();
    ended(&idle, Reason::Repetition, GameResult::Draw);
    play(&mut g, "g1f3 g8f6 f3g1 f6g8");
    assert_eq!(g.status(), Status::Started);
    play(&mut g, "g1f3 g8f6 f3g1");
    assert_eq!(g.status(), Status::Started);
    mv(&mut g, "f6g8");
    ended(&g, Reason::Repetition, GameResult::Draw);
}

#[test]
fn irreversible_move_cuts_repetition_history() {
    let mut g = Game::new();
    play(&mut g, "g1f3 g8f6 f3g1 f6g8 e2e4 e7e5");
    play(&mut g, "g1f3 g8f6 f3g1 f6g8");
    assert_eq!(g.claimable(), None);
}

#[test]
fn fifty_move_claim_and_seventy_five_automatic() {
    let mut g = Game::from_fen(&format!("{KR_V_K}99 80")).unwrap();
    assert_eq!(g.claimable(), None);
    mv(&mut g, "a1a2");
    assert_eq!(g.claimable(), Some(Reason::Fifty));
    let mut idle = g.clone();
    idle.apply(Cmd::ClaimDraw(Color::White)).unwrap();
    ended(&idle, Reason::Fifty, GameResult::Draw);
    g.apply(Cmd::ClaimDraw(Color::Black)).unwrap();
    ended(&g, Reason::Fifty, GameResult::Draw);

    let mut auto = Game::from_fen(&format!("{KR_V_K}149 90")).unwrap();
    mv(&mut auto, "a1a2");
    ended(&auto, Reason::Fifty, GameResult::Draw);
}

#[test]
fn mate_beats_seventy_five_move_rule() {
    let mut g = Game::from_fen("6k1/5ppp/8/8/8/8/8/R3K3 w - - 149 90").unwrap();
    mv(&mut g, "a1a8");
    ended(&g, Reason::Mate, GameResult::WhiteWins);
}

#[test]
fn offers_cross_clear_and_refuse() {
    let mut g = Game::new();
    assert_eq!(
        g.apply(Cmd::DrawOffer(Color::White)),
        Err(GameError::OfferTooEarly)
    );
    play(&mut g, "e2e4 e7e5");

    let ev = g.apply(Cmd::DrawOffer(Color::White)).unwrap();
    assert_eq!(
        ev,
        vec![Event::OfferChanged {
            offer: Some(Color::White)
        }]
    );
    assert_eq!(
        g.apply(Cmd::DrawOffer(Color::White)),
        Err(GameError::OfferPending)
    );
    assert_eq!(
        g.apply(Cmd::DrawAccept(Color::White)),
        Err(GameError::NoOffer)
    );
    // the offerer's own move keeps the offer
    mv(&mut g, "g1f3");
    assert_eq!(g.draw_offer(), Some(Color::White));
    // the opponent's move clears it
    let ev = mv(&mut g, "b8c6");
    assert_eq!(ev.last(), Some(&Event::OfferChanged { offer: None }));
    assert_eq!(g.draw_offer(), None);

    // the implicit decline started White's cooldown (offer made at ply 2)
    assert_eq!(
        g.apply(Cmd::DrawOffer(Color::White)),
        Err(GameError::OfferCooldown)
    );
    g.apply(Cmd::DrawOffer(Color::Black)).unwrap();
    let ev = g.apply(Cmd::DrawDecline(Color::White)).unwrap();
    assert_eq!(ev, vec![Event::OfferChanged { offer: None }]);
    assert_eq!(
        g.apply(Cmd::DrawDecline(Color::White)),
        Err(GameError::NoOffer)
    );
    assert_eq!(
        g.apply(Cmd::DrawOffer(Color::Black)),
        Err(GameError::OfferCooldown)
    );

    let mut fresh = Game::new();
    play(&mut fresh, "e2e4 e7e5");
    let mut crossing = fresh.clone();
    crossing.apply(Cmd::DrawOffer(Color::Black)).unwrap();
    crossing.apply(Cmd::DrawOffer(Color::White)).unwrap();
    ended(&crossing, Reason::Agreement, GameResult::Draw);

    fresh.apply(Cmd::DrawOffer(Color::Black)).unwrap();
    fresh.apply(Cmd::DrawAccept(Color::White)).unwrap();
    ended(&fresh, Reason::Agreement, GameResult::Draw);
    assert_eq!(fresh.draw_offer(), None);
}

#[test]
fn abort_only_before_ply_two() {
    let mut g = Game::new();
    mv(&mut g, "e2e4");
    let mut aborted = g.clone();
    aborted.apply(Cmd::Abort(Color::Black)).unwrap();
    ended(&aborted, Reason::Aborted, GameResult::Unfinished);
    let mut nostart = g.clone();
    nostart.apply(Cmd::NoStart).unwrap();
    ended(&nostart, Reason::NoStart, GameResult::Unfinished);
    mv(&mut g, "e7e5");
    assert_eq!(
        g.apply(Cmd::Abort(Color::White)),
        Err(GameError::NotAbortable)
    );
    assert_eq!(g.apply(Cmd::NoStart), Err(GameError::NotAbortable));
    assert_eq!(g.status(), Status::Started);
}

#[test]
fn resign_abandon_timeout_and_turn_checks() {
    let mut g = Game::new();
    let packed = parse_uci(g.position(), "e2e4").unwrap();
    assert_eq!(
        g.apply(Cmd::Move {
            by: Color::Black,
            packed
        }),
        Err(GameError::NotYourTurn)
    );
    assert_eq!(g.v(), 0);
    // too early: abort or no-start is the tool before ply 2
    for cmd in [
        Cmd::Resign(Color::White),
        Cmd::Abandon {
            loser: Color::Black,
        },
        Cmd::Timeout {
            loser: Color::White,
        },
    ] {
        assert_eq!(g.apply(cmd), Err(GameError::TooEarly));
        mv(&mut g, "e2e4");
        assert_eq!(g.apply(cmd), Err(GameError::TooEarly));
        g = Game::new();
    }
    assert_eq!((g.v(), g.status()), (0, Status::Started));
    play(&mut g, "e2e4 e7e5");
    for (cmd, reason, result) in [
        (
            Cmd::Resign(Color::White),
            Reason::Resign,
            GameResult::BlackWins,
        ),
        (
            Cmd::Abandon {
                loser: Color::Black,
            },
            Reason::Abandon,
            GameResult::WhiteWins,
        ),
        (
            Cmd::Timeout {
                loser: Color::White,
            },
            Reason::Timeout,
            GameResult::BlackWins,
        ),
    ] {
        let mut c = g.clone();
        c.apply(cmd).unwrap();
        ended(&c, reason, result);
    }
}

#[test]
fn pgn_with_clocks_and_fen_start() {
    let mut g = Game::new();
    play(&mut g, "e2e4 e7e5 g1f3");
    g.apply(Cmd::Resign(Color::Black)).unwrap();
    let pgn = g.pgn(
        &[("White", "A \"q\""), ("Black", "B"), ("Result", "ignored")],
        Some(&[18000, 17950, 17900]),
    );
    assert_eq!(
        pgn,
        "[White \"A \\\"q\\\"\"]\n[Black \"B\"]\n[Result \"1-0\"]\n\n\
         1. e4 { [%clk 0:03:00] } 1... e5 { [%clk 0:02:59.50] } 2. Nf3 { [%clk 0:02:59] } 1-0\n"
    );
    let plain = g.pgn(&[], None);
    assert!(plain.ends_with("\n\n1. e4 e5 2. Nf3 1-0\n"));

    let mut b = Game::from_fen("4k3/8/8/8/8/8/4P3/4K3 b - - 0 7").unwrap();
    mv(&mut b, "e8d8");
    mv(&mut b, "e2e4");
    let pgn = b.pgn(&[], None);
    assert!(pgn.contains("[SetUp \"1\"]\n[FEN \"4k3/8/8/8/8/8/4P3/4K3 b - - 0 7\"]"));
    assert!(pgn.ends_with("\n\n7... Kd8 8. e4 *\n"));
}

#[test]
fn declined_offer_cooldown_lasts_twenty_plies_per_player() {
    let mut g = Game::new();
    play(&mut g, "e2e4 e7e5");
    g.apply(Cmd::DrawOffer(Color::White)).unwrap(); // made at ply 2
    g.apply(Cmd::DrawDecline(Color::Black)).unwrap();
    let mut other = g.clone();
    other.apply(Cmd::DrawOffer(Color::Black)).unwrap(); // Black is not blocked
    // a Ruy Lopez without repetitions, plies 3 to 20
    let line = "g1f3 b8c6 f1b5 a7a6 b5a4 g8f6 e1g1 f8e7 f1e1 b7b5 a4b3 d7d6 c2c3 e8g8 h2h3 c6b8 \
                d2d4 b8d7";
    for uci in line.split_whitespace() {
        assert_eq!(
            g.apply(Cmd::DrawOffer(Color::White)),
            Err(GameError::OfferCooldown),
            "ply {}",
            g.ply()
        );
        mv(&mut g, uci);
    }
    assert_eq!(g.ply(), 20);
    assert_eq!(
        g.apply(Cmd::DrawOffer(Color::White)),
        Err(GameError::OfferCooldown)
    );
    play(&mut g, "b1d2 c8b7");
    assert_eq!(g.ply(), 22);
    g.apply(Cmd::DrawOffer(Color::White)).unwrap();
}

#[test]
fn move_that_clears_an_offer_also_starts_the_cooldown() {
    let mut g = Game::new();
    play(&mut g, "e2e4 e7e5");
    g.apply(Cmd::DrawOffer(Color::White)).unwrap();
    play(&mut g, "g1f3 b8c6");
    assert_eq!(g.draw_offer(), None);
    assert_eq!(
        g.apply(Cmd::DrawOffer(Color::White)),
        Err(GameError::OfferCooldown)
    );
}

#[test]
fn pgn_header_names_and_values_are_sanitised() {
    let mut g = Game::new();
    play(&mut g, "e2e4 e7e5");
    let pgn = g.pgn(
        &[
            ("Bad Name\"]\n[X", "v\n[Event \"x\"]\t"),
            ("Re sult", "ignored"),
            ("\"]", "dropped"),
        ],
        None,
    );
    assert!(pgn.starts_with("[BadNameX \"v [Event \\\"x\\\"] \"]\n[Result \"*\"]\n\n"));
    assert_eq!(pgn.matches("[Result").count(), 1);
}
