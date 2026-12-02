//! PGN assembly from an archived game, through `arena_core::game::Game::pgn`.

use arena_core::{
    codec::{Outcome, Status},
    game::{Cmd, Color, Game},
};

use crate::{error::StoreError, reader::ArchivedGame, types::RatingOutcome};

/// Days since 1970-01-01 to (year, month, day), proleptic Gregorian (Hinnant's algorithm).
fn civil_from_days(days: i64) -> (i64, u32, u32) {
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let month = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    let year = yoe + era * 400 + i64::from(month <= 2);
    (year, month, day)
}

/// `(YYYY.MM.DD, HH:MM:SS)` in UTC.
fn utc_date_time(ms: u64) -> (String, String) {
    let secs = ms / 1000;
    let (y, m, d) = civil_from_days(i64::try_from(secs / 86_400).unwrap_or(0));
    let rem = secs % 86_400;
    (
        format!("{y:04}.{m:02}.{d:02}"),
        format!("{:02}:{:02}:{:02}", rem / 3600, rem % 3600 / 60, rem % 60),
    )
}

fn termination(status: Status) -> &'static str {
    match status {
        Status::Timeout | Status::OutOfTime => "Time forfeit",
        Status::Abandoned => "Abandoned",
        Status::Created | Status::Started | Status::Aborted | Status::NoStart => "Unterminated",
        _ => "Normal",
    }
}

/// A game replayed from its moves only knows the results the rules decide (mate, draws). The
/// stored outcome is the truth: end the replayed game the way it ended (a resignation stands
/// for any decisive end, a mutual draw offer for any draw) so the PGN carries the right result.
fn apply_outcome(game: &mut Game, outcome: Outcome) {
    if game.is_over() {
        return;
    }
    let _ = match outcome {
        Outcome::White => game.apply(Cmd::Resign(Color::Black)),
        Outcome::Black => game.apply(Cmd::Resign(Color::White)),
        Outcome::Draw => {
            let turn = game.turn();
            game.apply(Cmd::DrawOffer(turn))
                .and_then(|_| game.apply(Cmd::DrawOffer(!turn)))
        }
        Outcome::None => return,
    };
}

pub(crate) fn assemble(archived: &ArchivedGame) -> Result<String, StoreError> {
    let s = &archived.summary;
    let h = &s.header;
    let mut game = Game::from_moves(&archived.moves)
        .map_err(|_| StoreError::Corrupt("archived moves do not replay"))?;
    apply_outcome(&mut game, s.outcome);

    let (date, time) = utc_date_time(h.start_ms);
    let mut headers: Vec<(&str, String)> = vec![
        (
            "Event",
            if h.rated { "Rated game" } else { "Casual game" }.to_owned(),
        ),
        (
            "Site",
            arena_core::ids::GameId::new(h.game_id)
                .map_or_else(|| h.game_id.to_string(), |id| id.to_base62()),
        ),
        ("Date", date.clone()),
        ("UTCDate", date),
        ("UTCTime", time),
        ("White", h.white.to_string()),
        ("Black", h.black.to_string()),
        (
            "TimeControl",
            format!("{}+{}", h.initial_cs / 100, h.increment_cs / 100),
        ),
        ("Termination", termination(s.status).to_owned()),
    ];
    if let RatingOutcome::Applied([white, black]) = s.rating {
        headers.push(("WhiteElo", white.before.to_string()));
        headers.push(("BlackElo", black.before.to_string()));
    }
    let headers: Vec<(&str, &str)> = headers.iter().map(|(k, v)| (*k, v.as_str())).collect();
    Ok(game.pgn(&headers, Some(&archived.clk_cs)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dates_are_correct() {
        assert_eq!(utc_date_time(0), ("1970.01.01".into(), "00:00:00".into()));
        // 2026-12-02 03:04:05 UTC
        assert_eq!(
            utc_date_time(1_796_180_645_000),
            ("2026.12.02".into(), "03:04:05".into())
        );
        // leap day
        assert_eq!(utc_date_time(1_709_164_800_000).0, "2024.02.29");
    }
}
