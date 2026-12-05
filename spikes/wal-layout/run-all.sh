#!/usr/bin/env bash
# Run the whole wal-layout measurement set sequentially, appending one RESULT line per run
# (preceded by a comment line with the command and the load average) to the output file.
#
#   spikes/wal-layout/run-all.sh <out-file> [begin-concurrent-binary]
#
# BIN overrides the stock binary (default: the release build in the target-wal dir).
# The begin-concurrent binary is the same crate linked against SQLite's begin-concurrent branch,
# see RUN-ON-LINUX.md; without it the BEGIN CONCURRENT runs are skipped.
set -euo pipefail

OUT=${1:?usage: run-all.sh <out-file> [begin-concurrent-binary]}
BC_BIN=${2:-}
BIN=${BIN:-target-wal/release/arena-spike-wal-layout}

run() {
    local bin=$1; shift
    echo "# $(date -u +%FT%TZ) load=$(uptime | sed 's/.*load averages*: //') $bin $*" >>"$OUT"
    "$bin" "$@" >>"$OUT" 2>&1 || echo "# FAILED (exit $?): $bin $*" >>"$OUT"
}

# 1. layout A vs B across offered load and live games (rotation 20 s so a run sees real deletes).
for rate in 5000 20000 50000; do
    for games in 15000 40000; do
        run "$BIN" run layout=a rate=$rate games=$games epoch=20 secs=60
        run "$BIN" run layout=b rate=$rate games=$games secs=60
    done
done

# 2. writer API: sqlx against the rusqlite runs of step 1 (twice: run-to-run noise), then both
# far above the target load to find which one falls behind first.
for repeat in 1 2; do
    for point in "20000 15000" "50000 40000"; do
        read -r rate games <<<"$point"
        run "$BIN" run layout=a api=sqlx rate=$rate games=$games epoch=20 secs=60
        if [ "$repeat" = 2 ]; then
            run "$BIN" run layout=a api=rusqlite rate=$rate games=$games epoch=20 secs=60
        fi
    done
done
run "$BIN" run layout=a api=rusqlite rate=400000 games=40000 epoch=10 warmup=20 secs=20
run "$BIN" run layout=a api=sqlx rate=400000 games=40000 epoch=10 warmup=20 secs=20

# 3. journal only (no game-end archive transaction): the layout's own page dirtying.
for point in "20000 15000" "50000 40000"; do
    read -r rate games <<<"$point"
    run "$BIN" run layout=a archive=false rate=$rate games=$games epoch=20 secs=60
    run "$BIN" run layout=b archive=false rate=$rate games=$games secs=60
done

# 4. BEGIN CONCURRENT W=4 against IMMEDIATE W=1 on the same SQLite build.
if [ -n "$BC_BIN" ]; then
    run "$BC_BIN" run layout=a mode=immediate rate=20000 games=15000 epoch=20 secs=60
    run "$BC_BIN" run layout=a mode=concurrent writers=4 rate=20000 games=15000 epoch=20 secs=60
    run "$BC_BIN" run layout=a mode=concurrent writers=4 rate=50000 games=40000 epoch=20 secs=60
    run "$BC_BIN" run layout=a mode=concurrent writers=4 tables=shared rate=20000 games=15000 epoch=3600 warmup=10 secs=40
    # Same again with the 64 MB TRUNCATE disabled (it waits on the readers a CONCURRENT writer
    # holds), then at a load a single writer may not carry.
    for point in "20000 15000 20 60" "50000 40000 20 60" "400000 40000 10 20"; do
        read -r rate games epoch secs <<<"$point"
        run "$BC_BIN" run layout=a mode=immediate truncate_mb=0 rate=$rate games=$games epoch=$epoch warmup=$((epoch * 2)) secs=$secs
        run "$BC_BIN" run layout=a mode=concurrent writers=4 truncate_mb=0 rate=$rate games=$games epoch=$epoch warmup=$((epoch * 2)) secs=$secs
    done
fi

# 5. rotation period 60 s (the design value): tables of 1.2M and 3M rows.
run "$BIN" run layout=a rate=20000 games=15000 epoch=60 secs=120
run "$BIN" run layout=a rate=50000 games=40000 epoch=60 secs=120

# 6. DELETE FROM of a 1M-row and a 3M-row old table, alone.
run "$BIN" delete-bench rows=1000000
run "$BIN" delete-bench rows=3000000
