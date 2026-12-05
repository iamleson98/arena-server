//! Command line parsing: `key=value` pairs and the validated run configuration.

use std::{collections::HashMap, error::Error, path::PathBuf, str::FromStr};

use crate::Res;

/// Raw `key=value` arguments.
pub struct Args(HashMap<String, String>);

impl Args {
    pub fn parse(items: impl Iterator<Item = String>) -> Res<Self> {
        let mut map = HashMap::new();
        for item in items {
            let (key, value) = item
                .split_once('=')
                .ok_or_else(|| format!("expected key=value, got `{item}`"))?;
            map.insert(key.to_owned(), value.to_owned());
        }
        Ok(Self(map))
    }

    pub fn get<T>(&self, key: &str, default: T) -> Res<T>
    where
        T: FromStr,
        T::Err: Error + Send + Sync + 'static,
    {
        match self.0.get(key) {
            Some(raw) => raw
                .parse()
                .map_err(|e| format!("bad value `{raw}` for {key}: {e}").into()),
            None => Ok(default),
        }
    }

    pub fn text(&self, key: &str, default: &str) -> String {
        self.0
            .get(key)
            .map_or_else(|| default.to_owned(), Clone::clone)
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum LayoutKind {
    /// Layout A: rotating append-only journal tables.
    Rotating,
    /// Layout B: `live_move` keyed by (game_id, ply), WITHOUT ROWID.
    LiveMove,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Api {
    Rusqlite,
    Sqlx,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum TxMode {
    Immediate,
    Concurrent,
}

impl TxMode {
    pub fn begin_sql(self) -> &'static str {
        match self {
            Self::Immediate => "BEGIN IMMEDIATE",
            Self::Concurrent => "BEGIN CONCURRENT",
        }
    }
}

#[derive(Clone, Debug)]
pub struct Config {
    pub layout: LayoutKind,
    pub api: Api,
    pub mode: TxMode,
    pub writers: usize,
    pub per_writer_tables: bool,
    /// Offered Move records per second (plies).
    pub rate: u64,
    pub games: usize,
    pub epoch_secs: u64,
    pub warmup_secs: u64,
    pub measure_secs: u64,
    pub dir: PathBuf,
    pub seed: u64,
    /// Run the game-end archive transaction (game, user_game, rating rows).
    pub archive: bool,
    /// TRUNCATE checkpoint when the WAL passes this many MB; 0 never truncates.
    pub truncate_mb: u64,
}

impl Config {
    pub fn from_args(args: &Args) -> Res<Self> {
        let layout = match args.text("layout", "a").as_str() {
            "a" => LayoutKind::Rotating,
            "b" => LayoutKind::LiveMove,
            other => return Err(format!("layout must be a or b, got `{other}`").into()),
        };
        let api = match args.text("api", "rusqlite").as_str() {
            "rusqlite" => Api::Rusqlite,
            "sqlx" => Api::Sqlx,
            other => return Err(format!("api must be rusqlite or sqlx, got `{other}`").into()),
        };
        let mode = match args.text("mode", "immediate").as_str() {
            "immediate" => TxMode::Immediate,
            "concurrent" => TxMode::Concurrent,
            other => {
                return Err(format!("mode must be immediate or concurrent, got `{other}`").into());
            }
        };
        let writers = args.get("writers", 1usize)?;
        let epoch_secs = args.get("epoch", 60u64)?;
        let default_warmup = if layout == LayoutKind::Rotating {
            2 * epoch_secs
        } else {
            5
        };
        let cfg = Self {
            layout,
            api,
            mode,
            writers,
            per_writer_tables: match args
                .text("tables", if writers > 1 { "per-writer" } else { "shared" })
                .as_str()
            {
                "shared" => false,
                "per-writer" => true,
                other => {
                    return Err(
                        format!("tables must be shared or per-writer, got `{other}`").into(),
                    );
                }
            },
            rate: args.get("rate", 20_000u64)?,
            games: args.get("games", 15_000usize)?,
            epoch_secs,
            warmup_secs: args.get("warmup", default_warmup)?,
            measure_secs: args.get("secs", 60u64)?,
            dir: PathBuf::from(args.text("dir", "target-wal/data")),
            seed: args.get("seed", 1u64)?,
            archive: args.get("archive", true)?,
            truncate_mb: args.get("truncate_mb", 64u64)?,
        };
        cfg.validate()?;
        Ok(cfg)
    }

    fn validate(&self) -> Res<()> {
        if self.writers == 0 || !crate::shard::SHARDS.is_multiple_of(self.writers) {
            return Err("writers must divide the 32 shards".into());
        }
        if self.mode == TxMode::Immediate && self.writers != 1 {
            return Err("mode=immediate is the single-writer design: writers=1".into());
        }
        if self.mode == TxMode::Concurrent && self.api != Api::Rusqlite {
            return Err("mode=concurrent is only wired for api=rusqlite".into());
        }
        let rotates = self.epoch_secs < self.warmup_secs + self.measure_secs;
        if self.layout == LayoutKind::Rotating
            && self.writers > 1
            && !self.per_writer_tables
            && rotates
        {
            return Err("shared journal tables with several writers cannot rotate: set epoch above the run length".into());
        }
        Ok(())
    }

    pub fn run_secs(&self) -> u64 {
        self.warmup_secs + self.measure_secs
    }
}
