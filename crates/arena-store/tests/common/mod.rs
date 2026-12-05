//! Shared helpers of the integration tests (also the pattern slice 8 reuses for load).
#![allow(dead_code)]

use std::path::Path;

use arena_core::{
    codec::{CreateRec, EndRec, JournalRec, MoveRec, Outcome, SnapshotRec, Status},
    game::{Cmd, Game, parse_uci},
};
use arena_store::{EndedGame, StoreConfig};
use sqlx::{ConnectOptions, Connection, SqliteConnection, sqlite::SqliteConnectOptions};

/// A legal Ruy Lopez line, 16 plies.
const LINE: &str =
    "e2e4 e7e5 g1f3 b8c6 f1b5 a7a6 b5a4 g8f6 e1g1 f8e7 f1e1 b7b5 a4b3 d7d6 c2c3 e8g8";

/// The first `n` (at most 16) packed moves of a legal game.
pub fn legal_moves(n: usize) -> Vec<u16> {
    let mut game = Game::new();
    let mut out = Vec::new();
    for uci in LINE.split(' ').take(n) {
        let packed = parse_uci(game.position(), uci).expect("legal uci");
        let by = game.turn();
        game.apply(Cmd::Move { by, packed }).expect("legal move");
        out.push(packed);
    }
    out
}

pub fn config(dir: &Path) -> StoreConfig {
    StoreConfig::new(dir.join("arena.db"))
}

pub fn header(id: u64, white: u64, black: u64, rated: bool) -> CreateRec {
    CreateRec {
        game_id: id,
        white,
        black,
        initial_cs: 18_000,
        increment_cs: 200,
        rated,
        perf: 1,
        start_ms: 1_800_000_000_000 + id,
        flags: 0,
        source_id: 9,
    }
}

pub fn create(id: u64, white: u64, black: u64) -> JournalRec {
    JournalRec::Create(header(id, white, black, true))
}

pub fn mv(id: u64, ply: u32, packed_move: u16) -> JournalRec {
    JournalRec::Move(MoveRec {
        game_id: id,
        ply,
        packed_move,
        clk_after_cs: 17_000 - ply * 10,
        recv_ms: 1_800_000_001_000 + u64::from(ply),
    })
}

/// `Move` records for plies `from..=to` of the legal line.
pub fn moves(id: u64, from: u32, to: u32) -> Vec<JournalRec> {
    let line = legal_moves(to as usize);
    (from..=to)
        .map(|p| mv(id, p, line[p as usize - 1]))
        .collect()
}

pub fn snapshot(id: u64, white: u64, black: u64, plies: usize) -> JournalRec {
    let moves = legal_moves(plies);
    JournalRec::Snapshot(SnapshotRec {
        header: header(id, white, black, true),
        clk_cs: (1..=plies as u32).map(|p| 17_000 - p * 10).collect(),
        moves,
        white_cs: 16_000,
        black_cs: 15_000,
        status: Status::Started,
    })
}

pub fn end_rec(id: u64, outcome: Outcome, end_ms: u64) -> JournalRec {
    JournalRec::End(EndRec {
        game_id: id,
        status: Status::Resign,
        outcome,
        end_ms,
    })
}

pub fn ended(id: u64, white: u64, black: u64, outcome: Outcome, end_ms: u64) -> EndedGame {
    let moves = legal_moves(16);
    EndedGame {
        header: header(id, white, black, true),
        status: Status::Resign,
        outcome,
        end_ms,
        clk_cs: (1..=16u32).map(|p| 17_000 - p * 10).collect(),
        moves,
        rating_hints: [1500, 1500],
        names: None,
    }
}

/// A raw connection to the same database, for assertions and fault injection.
pub async fn probe(cfg: &StoreConfig) -> SqliteConnection {
    SqliteConnectOptions::new()
        .filename(&cfg.path)
        .busy_timeout(std::time::Duration::from_secs(5))
        .connect()
        .await
        .expect("probe connection")
}

pub async fn count(conn: &mut SqliteConnection, sql: &str) -> i64 {
    sqlx::query_scalar(sqlx::AssertSqlSafe(sql.to_owned()))
        .fetch_one(&mut *conn)
        .await
        .expect("count query")
}

pub async fn close(conn: SqliteConnection) {
    conn.close().await.expect("close probe");
}
