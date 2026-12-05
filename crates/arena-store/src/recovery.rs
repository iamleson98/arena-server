//! Cold start: rebuild the live games from the journal.
//!
//! Both journal tables are read in `seq` order, the inactive one first (it holds the older
//! records; it is empty unless a rotation was interrupted). Per game the newest `Snapshot`
//! replaces everything before it unless it is behind the game as already reconstructed (a
//! replayed or reordered snapshot never rolls a game back), `Move` records after it are the
//! tail (deduplicated by ply), and a `Create` alone gives a header-only snapshot. A game that
//! has an archive row is never live, whatever its journal rows say (an `End` that does not
//! decode included). A game with an `End` record and no archive row is reported in
//! [`Recovery::needs_archive`] so the writer can repair it (`write_batch(&[],
//! &needs_archive)`).

use std::collections::HashMap;

use arena_core::{
    codec::{CreateRec, EndRec, JournalRec, MoveRec, SnapshotRec, Status},
    ids::GameId,
};
use sqlx::{Row, SqlitePool};

use crate::{
    archive::GAME_EXISTS,
    error::StoreError,
    schema::{META_ACTIVE, META_ID_HIGH_WATER, meta_value},
    types::{EndedGame, from_i64},
};

/// Rows fetched per keyset page.
const PAGE_ROWS: i64 = 8192;

const SELECT_PAGE: [&str; 2] = [
    "SELECT seq, game_id, payload FROM journal_0 WHERE seq > ? ORDER BY seq LIMIT ?",
    "SELECT seq, game_id, payload FROM journal_1 WHERE seq > ? ORDER BY seq LIMIT ?",
];
const SELECT_MAX_GAME: &str = "SELECT MAX(id) FROM game";

/// A repaired archive row has lost its creation rating hints; 0 means "no hint" (1500).
const NO_HINT: i16 = 0;

/// A live game as the shard's `Input::Recover` wants it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RecoveredGame {
    /// The newest snapshot, or a header-only one (no moves, full clocks, `Status::Started`).
    pub snapshot: SnapshotRec,
    /// `Move` records after the snapshot, consecutive plies starting at `snapshot.moves.len()+1`.
    pub tail: Vec<MoveRec>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct RecoveryStats {
    /// Journal rows read.
    pub rows: u64,
    /// Rows whose payload did not decode (or disagreed with their `game_id` column); skipped.
    pub bad_rows: u64,
    /// Games seen only through `Move` records (their header was lost); not recoverable.
    pub orphans: u64,
    /// Games whose tail had a gap in the plies; the tail stops at the gap.
    pub gaps: u64,
    /// Games with an archive row (ended and archived): never live.
    pub archived: u64,
    /// `Snapshot` records ignored because they were behind the reconstructed game.
    pub stale_snapshots: u64,
    /// Ended games without an archive row and without enough data to build one.
    pub unrepairable: u64,
}

#[derive(Debug, Clone)]
pub struct Recovery {
    /// Live games, ascending by id.
    pub games: Vec<RecoveredGame>,
    /// Games whose `End` is journaled but whose archive transaction is missing, ascending by id.
    pub needs_archive: Vec<EndedGame>,
    /// Largest game id over `game`, `meta` and every journal row: feed it to
    /// `GameIdGen::resume`. `None` for an empty database.
    pub max_game_id: Option<GameId>,
    pub stats: RecoveryStats,
}

/// Base snapshot, cleaned tail, tail had a gap.
type Parts = (SnapshotRec, Vec<MoveRec>, bool);

#[derive(Default)]
struct Acc {
    header: Option<CreateRec>,
    snapshot: Option<SnapshotRec>,
    tail: Vec<MoveRec>,
    end: Option<EndRec>,
}

impl Acc {
    /// False when the record was a `Snapshot` behind the reconstructed game and was ignored.
    fn apply(&mut self, rec: JournalRec) -> bool {
        match rec {
            JournalRec::Create(c) => {
                self.header.get_or_insert(c);
            }
            JournalRec::Snapshot(s) => {
                if s.moves.len() < self.ply() {
                    return false;
                }
                self.snapshot = Some(s);
                self.tail.clear();
            }
            JournalRec::Move(m) => self.tail.push(m),
            JournalRec::End(e) => self.end = Some(e),
        }
        true
    }

    /// The ply the game has reached so far: the base snapshot plus the contiguous tail.
    fn ply(&self) -> usize {
        let base = self.snapshot.as_ref().map_or(0, |s| s.moves.len());
        let mut expected = base + 1;
        for rec in &self.tail {
            let ply = rec.ply as usize;
            if ply == expected {
                expected += 1;
            } else if ply > expected {
                break;
            }
        }
        expected - 1
    }

    /// The base snapshot (or a header-only one) with its cleaned tail and whether the tail had
    /// a gap; `None` when the game's header is gone. The `End` record is returned either way.
    fn into_parts(self) -> (Option<Parts>, Option<EndRec>) {
        let base = match (self.snapshot, self.header) {
            (Some(s), _) => Some(s),
            (None, Some(h)) => Some(header_only(h)),
            (None, None) => None,
        };
        let base = base.map(|base| {
            let (tail, gap) = clean_tail(base.moves.len(), self.tail);
            (base, tail, gap)
        });
        (base, self.end)
    }
}

fn header_only(header: CreateRec) -> SnapshotRec {
    SnapshotRec {
        moves: Vec::new(),
        clk_cs: Vec::new(),
        white_cs: header.initial_cs,
        black_cs: header.initial_cs,
        status: Status::Started,
        header,
    }
}

/// Keeps the moves that continue the base in order, dropping replays (`ply <= len`); stops at
/// the first gap and says so.
fn clean_tail(base_len: usize, tail: Vec<MoveRec>) -> (Vec<MoveRec>, bool) {
    let mut expected = base_len + 1;
    let mut out = Vec::with_capacity(tail.len());
    for rec in tail {
        let ply = rec.ply as usize;
        if ply < expected {
            continue;
        }
        if ply > expected {
            return (out, true);
        }
        out.push(rec);
        expected += 1;
    }
    (out, false)
}

fn ended_game(base: SnapshotRec, tail: Vec<MoveRec>, end: &EndRec) -> EndedGame {
    let mut moves = base.moves;
    let mut clk_cs = base.clk_cs;
    for rec in tail {
        moves.push(rec.packed_move);
        clk_cs.push(rec.clk_after_cs);
    }
    EndedGame {
        header: base.header,
        status: end.status,
        outcome: end.outcome,
        end_ms: end.end_ms,
        moves,
        clk_cs,
        rating_hints: [NO_HINT; 2],
        names: None,
    }
}

pub(crate) async fn recover(pool: &SqlitePool) -> Result<Recovery, StoreError> {
    let mut tx = pool.begin().await?;
    let active = usize::try_from(meta_value(&mut tx, META_ACTIVE).await?)
        .ok()
        .filter(|a| *a < 2)
        .ok_or(StoreError::Corrupt("active journal"))?;
    let mut max_id = from_i64(
        meta_value(&mut tx, META_ID_HIGH_WATER).await?,
        "id high water",
    )?;
    if let Some(id) = sqlx::query(SELECT_MAX_GAME)
        .fetch_one(&mut *tx)
        .await?
        .try_get::<Option<i64>, _>(0)?
    {
        max_id = max_id.max(from_i64(id, "game id")?);
    }

    let mut stats = RecoveryStats::default();
    let mut accs: HashMap<u64, Acc> = HashMap::new();
    for table in [1 - active, active] {
        let mut after = 0_i64;
        loop {
            let rows = sqlx::query(SELECT_PAGE[table])
                .bind(after)
                .bind(PAGE_ROWS)
                .fetch_all(&mut *tx)
                .await?;
            let Some(last) = rows.last() else { break };
            after = last.try_get(0)?;
            for row in &rows {
                stats.rows += 1;
                let id_col: i64 = row.try_get(1)?;
                let decoded = JournalRec::decode(row.try_get::<&[u8], _>(2)?)
                    .ok()
                    .filter(|rec| i64::try_from(rec.game_id()).is_ok_and(|id| id == id_col));
                let Some(rec) = decoded else {
                    stats.bad_rows += 1;
                    continue;
                };
                max_id = max_id.max(rec.game_id());
                if !accs.entry(rec.game_id()).or_default().apply(rec) {
                    stats.stale_snapshots += 1;
                }
            }
        }
    }

    let mut ids: Vec<u64> = accs.keys().copied().collect();
    ids.sort_unstable();
    let mut games = Vec::new();
    let mut needs_archive = Vec::new();
    for id in ids {
        let (base, end) = accs.remove(&id).unwrap_or_default().into_parts();
        // Every candidate is checked, with or without a decodable End.
        let archived = sqlx::query(GAME_EXISTS)
            .bind(i64::try_from(id).map_err(|_| StoreError::OutOfRange("game id"))?)
            .fetch_optional(&mut *tx)
            .await?
            .is_some();
        if archived {
            stats.archived += 1;
            continue;
        }
        match (base, end) {
            (Some((snapshot, tail, gap)), None) => {
                stats.gaps += u64::from(gap);
                games.push(RecoveredGame { snapshot, tail });
            }
            (None, None) => stats.orphans += 1,
            (Some((base, tail, gap)), Some(end)) => {
                stats.gaps += u64::from(gap);
                needs_archive.push(ended_game(base, tail, &end));
            }
            // The End survived but the Create and Snapshot were rotated away: nothing to archive.
            (None, Some(_)) => stats.unrepairable += 1,
        }
    }
    tx.commit().await?;
    Ok(Recovery {
        games,
        needs_archive,
        max_game_id: (max_id > 0).then(|| GameId::new(max_id)).flatten(),
        stats,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn mv(ply: u32) -> MoveRec {
        MoveRec {
            game_id: 1,
            ply,
            packed_move: 0,
            clk_after_cs: 0,
            recv_ms: 0,
        }
    }

    fn plies(tail: &[MoveRec]) -> Vec<u32> {
        tail.iter().map(|m| m.ply).collect()
    }

    #[test]
    fn the_tail_continues_the_base_without_replays_or_gaps() {
        let (tail, gap) = clean_tail(2, vec![mv(1), mv(2), mv(3), mv(3), mv(4)]);
        assert_eq!((plies(&tail), gap), (vec![3, 4], false));
        let (tail, gap) = clean_tail(0, vec![mv(1), mv(2), mv(4), mv(5)]);
        assert_eq!((plies(&tail), gap), (vec![1, 2], true));
        let (tail, gap) = clean_tail(3, vec![mv(5)]);
        assert_eq!((plies(&tail), gap), (vec![], true));
        assert_eq!(clean_tail(3, Vec::new()), (Vec::new(), false));
    }
}
