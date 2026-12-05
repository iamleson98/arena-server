//! Spike `wal-layout`: which SQLite journal layout the writer should use (ARCHITECTURE §6, S5).
//!
//! `wal-layout run key=value...` runs one measured load; `wal-layout delete-bench rows=N` times
//! the rotation `DELETE`. See `RUN-ON-LINUX.md` for the exact commands.

mod args;
mod checkpoint;
mod conn;
mod delete_bench;
mod layout;
mod recovery;
mod run;
mod shard;
mod stats;
mod workload;
mod writer;

use args::{Args, Config};

pub type BoxError = Box<dyn std::error::Error + Send + Sync>;
pub type Res<T> = Result<T, BoxError>;

const USAGE: &str = "usage: wal-layout run|delete-bench key=value...";

fn main() -> Res<()> {
    let mut argv = std::env::args().skip(1);
    let command = argv.next().ok_or(USAGE)?;
    let args = Args::parse(argv)?;
    match command.as_str() {
        "run" => run::execute(&Config::from_args(&args)?),
        "delete-bench" => delete_bench::execute(&args),
        _ => Err(USAGE.into()),
    }
}
