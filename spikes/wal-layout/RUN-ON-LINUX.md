# Re-running the wal-layout spike on the VPS

The numbers in `docs/CAPACITY.md` ("S5 writer layout") were taken on a macOS dev box, where
`fsync` and APFS differ from Linux ext4/xfs. Re-run everything on the target box and replace
the table; the relative A vs B shape should hold, the absolute latencies will move.

## Prerequisites

- Rust toolchain (the workspace pins edition 2024), `git`, `cc`, `make`, `tclsh` (only for the
  begin-concurrent build), `iostat` or `pidstat` (package `sysstat`) for disk writes.
- Put the data directory on the same filesystem and device the server will use for its database
  (`dir=` below), and stop other heavy processes. Record `uptime` and the kernel/filesystem.

## 1. Stock build (bundled SQLite)

```bash
cd arena-server
export CARGO_TARGET_DIR=$PWD/target-wal
cargo build --release -p arena-spike-wal-layout
```

## 2. begin-concurrent build (optional, for the CONCURRENT rows)

The build script lives in the quizz repo; it clones SQLite's `begin-concurrent` branch at a pinned
commit (71f1e0e7384acdd2f80814a52df5f68cc4b99f33, SQLite 3.55.0) and builds a static
`libsqlite3.a`. libsqlite3-sys is then pointed at it instead of the bundled copy.

```bash
SQLITE_OUT=$HOME/sqlite-bc /path/to/quizz/scripts/build-sqlite.sh
LIBSQLITE3_SYS_USE_PKG_CONFIG=1 SQLITE3_STATIC=1 \
  SQLITE3_LIB_DIR=$HOME/sqlite-bc/lib SQLITE3_INCLUDE_DIR=$HOME/sqlite-bc/include \
  CARGO_TARGET_DIR=$PWD/target-wal-bc cargo build --release -p arena-spike-wal-layout
```

## 3. Run everything (about 75 minutes, sequential)

```bash
spikes/wal-layout/run-all.sh wal-results.txt target-wal-bc/release/arena-spike-wal-layout
```

Set `BIN=...` to use another stock binary and pass no second argument to skip CONCURRENT. A failed run is recorded as a `# FAILED` line and the script goes on. Each
run appends a `# <date> load=<loadavg> <command>` line and one `RESULT key=value ...` line.
The run database is created under `target-wal/data` by default; add `dir=/var/lib/arena-spike`
to every `run`/`delete-bench` call in the script (or edit `run()`) to use the real data disk.

## 4. Single runs

```bash
B=target-wal/release/arena-spike-wal-layout
$B run layout=a rate=20000 games=15000 epoch=20 secs=60            # layout A, rusqlite
$B run layout=b rate=20000 games=15000 secs=60                     # layout B
$B run layout=a api=sqlx rate=20000 games=15000 epoch=20 secs=60   # same SQL through sqlx
$B run layout=a archive=false rate=20000 games=15000 epoch=20      # journal only, no game-end txn
$B delete-bench rows=1000000                                       # DELETE FROM of a 1M-row table
```

`key=value` options of `run`: `layout` (a|b), `api` (rusqlite|sqlx), `mode` (immediate|concurrent),
`writers`, `tables` (shared|per-writer), `rate` (Move records/s), `games` (live games), `epoch`
(rotation seconds), `warmup`, `secs` (measured seconds), `archive` (true|false), `truncate_mb` (WAL size that triggers the TRUNCATE checkpoint, 0 never,
default 64), `dir`, `seed`.

## 5. Extra measurements the macOS box could not give

- Bytes actually written to the device (the program reports WAL bytes from the SQLite WAL hook,
  which excludes checkpoint writes to the main database file): run `pidstat -d 1 -C
  arena-spike` or `iostat -x 1` next to a run and record the device write MB/s.
- Cold recovery: the program's `recovery_ms` reads a warm OS cache right after the run. For a
  cold figure, divide `db_mb` by the disk's sequential read throughput (`fio` or `dd`) and add
  the warm `recovery_ms`; this is an estimate until measured with a real `kill -9` restart (S4).
- `fsync` cost: compare `commit_p99_ms` with `synchronous=NORMAL` (WAL syncs only at checkpoint)
  against the real disk's flush time.
