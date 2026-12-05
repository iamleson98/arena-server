use arena_core::codec::{Outcome, Status};
use arena_core::game::{GameResult, Reason, Status as GameStatus};
use std::collections::HashSet;

const REASONS: [Reason; 13] = [
    Reason::Mate,
    Reason::Resign,
    Reason::Stalemate,
    Reason::Agreement,
    Reason::Repetition,
    Reason::Fifty,
    Reason::Insufficient,
    Reason::Timeout,
    Reason::OutOfTime,
    Reason::Aborted,
    Reason::NoStart,
    Reason::Abandon,
    Reason::VariantEnd,
];

#[test]
fn every_end_reason_has_its_own_stored_status() {
    let mut seen = HashSet::new();
    for reason in REASONS {
        let stored = Status::from(GameStatus::Ended(reason));
        assert!(
            seen.insert(stored as u8),
            "{reason:?} shares a stored value"
        );
    }
    assert_eq!(Status::from(GameStatus::Started), Status::Started);
    assert!(!seen.contains(&(Status::Started as u8)));
}

#[test]
fn results_map_one_to_one() {
    assert_eq!(Outcome::from(GameResult::WhiteWins), Outcome::White);
    assert_eq!(Outcome::from(GameResult::BlackWins), Outcome::Black);
    assert_eq!(Outcome::from(GameResult::Draw), Outcome::Draw);
    assert_eq!(Outcome::from(GameResult::Unfinished), Outcome::None);
}
