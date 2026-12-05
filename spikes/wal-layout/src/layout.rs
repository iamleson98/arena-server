//! The two journal layouts, the shared archive transaction and database creation.

use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    time::{Duration, Instant},
};

use rusqlite::{Connection, params};

use crate::{
    Res,
    args::{Config, LayoutKind},
    conn::{Conn, Val},
    shard::{Kind, Rec},
    workload::{Game, PERFS, USERS},
};

const FILLER: [u8; 512] = [0x5a; 512];
const CHUNKS: [usize; 4] = [256, 64, 16, 1];

pub fn db_path(dir: &Path) -> PathBuf {
    dir.join("arena.db")
}

/// `journal_<slot>` (layout A), one table pair per writer when `per_writer` is set.
pub fn journal_table(slot: u32, writer: usize, per_writer: bool) -> String {
    if per_writer {
        format!("journal_{slot}_w{writer}")
    } else {
        format!("journal_{slot}")
    }
}

/// Largest multi-row insert (256, 64, 16 or 1 rows) that fits the records left.
fn chunk_rows(left: usize) -> usize {
    CHUNKS.into_iter().find(|&n| n <= left).unwrap_or(1)
}

fn multi_insert(head: &str, row: &str, rows: usize) -> String {
    let tuples = vec![row; rows].join(",");
    format!("{head} VALUES {tuples}")
}

pub struct Rotation {
    pub dur: Duration,
    pub rows: usize,
}

pub trait Layout {
    /// Make room for the batch (rotation of the journal tables); may reorder the batch.
    async fn rotate<C: Conn>(&mut self, conn: &mut C, batch: &mut [Rec]) -> Res<Vec<Rotation>>;
    /// Write the batch's journal rows inside the open transaction.
    async fn write<C: Conn>(&mut self, conn: &mut C, batch: &[Rec]) -> Res<()>;
    /// Epoch of the journal table currently written (0 for layouts without rotation).
    fn epoch(&self) -> u32;
}

/// Layout A: records append to `journal_<epoch % 2>`; at rotation the table about to be reused is
/// emptied with `DELETE FROM` (no WHERE), as every live game has a newer Snapshot by then.
pub struct Rotating {
    writer: usize,
    per_writer: bool,
    epoch: u32,
    sql: HashMap<(u32, usize), String>,
}

impl Rotating {
    pub fn new(cfg: &Config, writer: usize) -> Self {
        Self {
            writer,
            per_writer: cfg.per_writer_tables,
            epoch: 0,
            sql: HashMap::new(),
        }
    }

    fn table(&self, epoch: u32) -> String {
        journal_table(epoch % 2, self.writer, self.per_writer)
    }

    fn insert_sql(&mut self, epoch: u32, rows: usize) -> &str {
        let table = self.table(epoch);
        self.sql.entry((epoch % 2, rows)).or_insert_with(|| {
            multi_insert(
                &format!("INSERT INTO {table}(game_id, kind, ply, payload)"),
                "(?,?,?,?)",
                rows,
            )
        })
    }
}

impl Layout for Rotating {
    fn epoch(&self) -> u32 {
        self.epoch
    }

    async fn rotate<C: Conn>(&mut self, conn: &mut C, batch: &mut [Rec]) -> Res<Vec<Rotation>> {
        batch.sort_by_key(|r| r.epoch);
        let newest = batch.last().map_or(self.epoch, |r| r.epoch);
        let mut done = Vec::new();
        while self.epoch < newest {
            self.epoch += 1;
            let sql = format!("DELETE FROM {}", self.table(self.epoch));
            let started = Instant::now();
            conn.exec_batch("BEGIN IMMEDIATE").await?;
            let rows = conn.execute(&sql, &[]).await?;
            conn.exec_batch("COMMIT").await?;
            done.push(Rotation {
                dur: started.elapsed(),
                rows,
            });
        }
        Ok(done)
    }

    async fn write<C: Conn>(&mut self, conn: &mut C, batch: &[Rec]) -> Res<()> {
        for group in batch.chunk_by(|a, b| a.epoch == b.epoch) {
            let epoch = group[0].epoch;
            let mut left = group;
            while !left.is_empty() {
                let (head, rest) = left.split_at(chunk_rows(left.len()));
                let params: Vec<Val> = head
                    .iter()
                    .flat_map(|r| {
                        [
                            Val::Int(r.game_id),
                            Val::Int(r.kind as i64),
                            Val::Int(i64::from(r.ply)),
                            Val::Blob(&r.payload),
                        ]
                    })
                    .collect();
                conn.execute(self.insert_sql(epoch, head.len()), &params)
                    .await?;
                left = rest;
            }
        }
        Ok(())
    }
}

/// Layout B: `live_move` rows keyed by (game_id, ply), deleted per game at game end.
#[derive(Default)]
pub struct LiveMoves {
    move_sql: HashMap<usize, String>,
    create_sql: HashMap<usize, String>,
}

impl Layout for LiveMoves {
    fn epoch(&self) -> u32 {
        0
    }

    async fn rotate<C: Conn>(&mut self, _: &mut C, _: &mut [Rec]) -> Res<Vec<Rotation>> {
        Ok(Vec::new())
    }

    async fn write<C: Conn>(&mut self, conn: &mut C, batch: &[Rec]) -> Res<()> {
        let creates: Vec<&Rec> = batch.iter().filter(|r| r.kind == Kind::Create).collect();
        let mut left = creates.as_slice();
        while !left.is_empty() {
            let (head, rest) = left.split_at(chunk_rows(left.len()));
            let params: Vec<Val> = head
                .iter()
                .flat_map(|r| [Val::Int(r.game_id), Val::Blob(&r.payload)])
                .collect();
            let sql = self.create_sql.entry(head.len()).or_insert_with(|| {
                multi_insert(
                    "INSERT INTO live_game(game_id, header)",
                    "(?,?)",
                    head.len(),
                )
            });
            conn.execute(sql, &params).await?;
            left = rest;
        }

        let moves: Vec<&Rec> = batch.iter().filter(|r| r.kind == Kind::Move).collect();
        let mut left = moves.as_slice();
        while !left.is_empty() {
            let (head, rest) = left.split_at(chunk_rows(left.len()));
            let params: Vec<Val> = head
                .iter()
                .flat_map(|r| {
                    let (mv, clk, recv) = move_fields(&r.payload);
                    [
                        Val::Int(r.game_id),
                        Val::Int(i64::from(r.ply)),
                        Val::Int(mv),
                        Val::Int(clk),
                        Val::Int(recv),
                    ]
                })
                .collect();
            let sql = self.move_sql.entry(head.len()).or_insert_with(|| {
                multi_insert(
                    "INSERT INTO live_move(game_id, ply, mv, clk, recv_ms)",
                    "(?,?,?,?,?)",
                    head.len(),
                )
            });
            conn.execute(sql, &params).await?;
            left = rest;
        }

        for end in batch.iter().filter(|r| r.kind == Kind::End) {
            conn.execute(
                "DELETE FROM live_move WHERE game_id=?",
                &[Val::Int(end.game_id)],
            )
            .await?;
            conn.execute(
                "DELETE FROM live_game WHERE game_id=?",
                &[Val::Int(end.game_id)],
            )
            .await?;
        }
        Ok(())
    }
}

/// A Move payload is `mv: u16, clk_after_cs: u32, recv_ms: u32` plus padding.
fn move_fields(payload: &[u8]) -> (i64, i64, i64) {
    let word = |at: usize| {
        u32::from_le_bytes([
            payload[at],
            payload[at + 1],
            payload[at + 2],
            payload[at + 3],
        ])
    };
    (
        i64::from(u16::from_le_bytes([payload[0], payload[1]])),
        i64::from(word(2)),
        i64::from(word(6)),
    )
}

/// Game end, in the batch's transaction: archive row (~400 B), two `user_game` rows, read and
/// update of the two rating rows.
pub async fn archive_games<C: Conn>(conn: &mut C, batch: &[Rec]) -> Res<()> {
    for rec in batch.iter().filter(|r| r.kind == Kind::End) {
        let end = rec
            .end
            .as_ref()
            .expect("End record carries its archive data");
        let plies = end.plies as usize;
        conn.execute(
            "INSERT INTO game(id, white, black, ended_ms, result, moves, clocks, meta) VALUES (?,?,?,?,?,?,?,?)",
            &[
                Val::Int(rec.game_id),
                Val::Int(end.white),
                Val::Int(end.black),
                Val::Int(end.ended_ms),
                Val::Int(rec.game_id % 3),
                Val::Blob(&FILLER[..2 * plies]),
                Val::Blob(&FILLER[..3 * plies / 2]),
                Val::Blob(&FILLER[..128]),
            ],
        )
        .await?;
        conn.execute(
            "INSERT INTO user_game(user_id, ended_ms, game_id) VALUES (?,?,?),(?,?,?)",
            &[
                Val::Int(end.white),
                Val::Int(end.ended_ms),
                Val::Int(rec.game_id),
                Val::Int(end.black),
                Val::Int(end.ended_ms),
                Val::Int(rec.game_id),
            ],
        )
        .await?;
        let perf = rec.game_id % PERFS;
        for (user, delta) in [(end.white, 8.0), (end.black, -8.0)] {
            let key = [Val::Int(user), Val::Int(perf)];
            let [mu, phi, sigma, _] = conn
                .query4(
                    "SELECT mu, phi, sigma, nb FROM rating WHERE user_id=? AND perf=?",
                    &key,
                )
                .await?;
            conn.execute(
                "UPDATE rating SET mu=?, phi=?, sigma=?, nb=nb+1, last_ms=? WHERE user_id=? AND perf=?",
                &[Val::Real(mu + delta), Val::Real(phi * 0.99), Val::Real(sigma), Val::Int(end.ended_ms), Val::Int(user), Val::Int(perf)],
            )
            .await?;
        }
    }
    Ok(())
}

/// Create and fill the database: schema, 100k users' ratings and, for layout B, the live games
/// at their starting plies. Ends with a TRUNCATE checkpoint so the run starts on an empty WAL.
pub fn create_database(cfg: &Config, games: &[Game]) -> Res<()> {
    std::fs::create_dir_all(&cfg.dir)?;
    let path = db_path(&cfg.dir);
    for suffix in ["", "-wal", "-shm"] {
        let _ = std::fs::remove_file(format!("{}{suffix}", path.display()));
    }
    let mut conn = Connection::open(&path)?;
    conn.execute_batch("PRAGMA page_size=4096; PRAGMA journal_mode=WAL; PRAGMA synchronous=OFF; PRAGMA cache_size=-262144;")?;
    conn.execute_batch(
        "CREATE TABLE game(id INTEGER PRIMARY KEY, white INTEGER NOT NULL, black INTEGER NOT NULL,
             ended_ms INTEGER NOT NULL, result INTEGER NOT NULL, moves BLOB NOT NULL, clocks BLOB NOT NULL, meta BLOB NOT NULL);
         CREATE TABLE user_game(user_id INTEGER NOT NULL, ended_ms INTEGER NOT NULL, game_id INTEGER NOT NULL,
             PRIMARY KEY(user_id, ended_ms, game_id)) WITHOUT ROWID;
         CREATE TABLE rating(user_id INTEGER NOT NULL, perf INTEGER NOT NULL, mu REAL NOT NULL, phi REAL NOT NULL,
             sigma REAL NOT NULL, nb INTEGER NOT NULL, last_ms INTEGER NOT NULL, PRIMARY KEY(user_id, perf)) WITHOUT ROWID;",
    )?;
    match cfg.layout {
        LayoutKind::Rotating => {
            for writer in 0..if cfg.per_writer_tables { cfg.writers } else { 1 } {
                for slot in 0..2 {
                    conn.execute_batch(&format!(
                        "CREATE TABLE {}(seq INTEGER PRIMARY KEY, game_id INTEGER NOT NULL, kind INTEGER NOT NULL,
                             ply INTEGER NOT NULL, payload BLOB NOT NULL);",
                        journal_table(slot, writer, cfg.per_writer_tables)
                    ))?;
                }
            }
        }
        LayoutKind::LiveMove => conn.execute_batch(
            "CREATE TABLE live_game(game_id INTEGER PRIMARY KEY, header BLOB NOT NULL) WITHOUT ROWID;
             CREATE TABLE live_move(game_id INTEGER NOT NULL, ply INTEGER NOT NULL, mv INTEGER NOT NULL,
                 clk INTEGER NOT NULL, recv_ms INTEGER NOT NULL, PRIMARY KEY(game_id, ply)) WITHOUT ROWID;",
        )?,
    }

    let tx = conn.transaction()?;
    {
        let mut insert = tx.prepare("INSERT INTO rating VALUES (?,?,1500.0,350.0,0.06,0,0)")?;
        for user in 0..USERS {
            for perf in 0..PERFS {
                insert.execute(params![user, perf])?;
            }
        }
    }
    if cfg.layout == LayoutKind::LiveMove {
        let mut create = tx.prepare("INSERT INTO live_game VALUES (?,?)")?;
        let mut mv = tx.prepare("INSERT INTO live_move VALUES (?,?,?,?,?)")?;
        for game in games {
            create.execute(params![game.id, &FILLER[..64]])?;
            for ply in 1..=i64::from(game.ply) {
                mv.execute(params![game.id, ply, ply * 7, ply * 300, ply * 2000])?;
            }
        }
    }
    tx.commit()?;
    conn.query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |_| Ok(()))?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn chunks_are_256_64_16_1() {
        let mut left = 2048 + 64 + 17;
        let mut sizes = Vec::new();
        while left > 0 {
            let n = chunk_rows(left);
            sizes.push(n);
            left -= n;
        }
        assert_eq!(sizes.iter().sum::<usize>(), 2048 + 64 + 17);
        assert!(sizes.iter().all(|s| CHUNKS.contains(s)));
        assert_eq!(sizes[..8], [256; 8]);
    }
}
