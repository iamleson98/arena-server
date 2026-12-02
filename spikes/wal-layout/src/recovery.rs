//! Restart cost: read the journal back into per-game memory, as a restarted server would.

use std::{
    collections::HashMap,
    time::{Duration, Instant},
};

use rusqlite::{Connection, OpenFlags};

use crate::{
    Res,
    args::{Config, LayoutKind},
    layout::{db_path, journal_table},
    shard::Kind,
};

pub struct Recovery {
    pub dur: Duration,
    pub rows: usize,
    pub games: usize,
}

/// One live game as rebuilt from the journal: last applied ply and its packed state.
#[derive(Default)]
struct GameState {
    ply: i64,
    bytes: Vec<u8>,
}

impl GameState {
    fn apply_move(&mut self, ply: i64, mv: &[u8]) {
        if ply > self.ply {
            self.ply = ply;
            self.bytes.extend_from_slice(mv);
        }
    }
}

type Games = HashMap<i64, GameState>;

/// `last_epochs[w]` is the last epoch writer `w` wrote to.
pub fn recover(cfg: &Config, last_epochs: &[u32]) -> Res<Recovery> {
    let conn = Connection::open_with_flags(db_path(&cfg.dir), OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    let started = Instant::now();
    let (games, rows) = match cfg.layout {
        LayoutKind::Rotating => recover_rotating(&conn, cfg, last_epochs)?,
        LayoutKind::LiveMove => recover_live_moves(&conn)?,
    };
    Ok(Recovery {
        dur: started.elapsed(),
        rows,
        games: games.len(),
    })
}

/// Old table then new table, in `seq` order: a Snapshot replaces the game, later Moves append.
fn recover_rotating(conn: &Connection, cfg: &Config, last_epochs: &[u32]) -> Res<(Games, usize)> {
    let mut games = Games::new();
    let mut rows = 0;
    let writers = if cfg.per_writer_tables {
        cfg.writers
    } else {
        1
    };
    for (writer, &last_epoch) in last_epochs.iter().enumerate().take(writers) {
        for epoch in last_epoch.saturating_sub(1)..=last_epoch {
            let table = journal_table(epoch % 2, writer, cfg.per_writer_tables);
            let mut stmt = conn.prepare(&format!(
                "SELECT game_id, kind, ply, payload FROM {table} ORDER BY seq"
            ))?;
            let mut cursor = stmt.query([])?;
            while let Some(row) = cursor.next()? {
                rows += 1;
                let (id, kind, ply): (i64, i64, i64) = (row.get(0)?, row.get(1)?, row.get(2)?);
                let payload = row.get_ref(3)?.as_blob()?;
                match kind {
                    k if k == Kind::Create as i64 => {
                        games.insert(id, GameState::default());
                    }
                    k if k == Kind::Snapshot as i64 => {
                        games.insert(
                            id,
                            GameState {
                                ply,
                                bytes: payload.to_vec(),
                            },
                        );
                    }
                    k if k == Kind::Move as i64 => {
                        games.entry(id).or_default().apply_move(ply, &payload[..2])
                    }
                    _ => {
                        games.remove(&id);
                    }
                }
            }
        }
    }
    Ok((games, rows))
}

fn recover_live_moves(conn: &Connection) -> Res<(Games, usize)> {
    let mut games = Games::new();
    let mut rows = 0;
    let mut stmt = conn.prepare("SELECT game_id FROM live_game")?;
    let mut cursor = stmt.query([])?;
    while let Some(row) = cursor.next()? {
        games.insert(row.get(0)?, GameState::default());
        rows += 1;
    }
    let mut stmt = conn.prepare("SELECT game_id, ply, mv FROM live_move")?;
    let mut cursor = stmt.query([])?;
    while let Some(row) = cursor.next()? {
        rows += 1;
        let mv: i64 = row.get(2)?;
        games
            .entry(row.get(0)?)
            .or_default()
            .apply_move(row.get(1)?, &(mv as u16).to_le_bytes());
    }
    Ok((games, rows))
}
