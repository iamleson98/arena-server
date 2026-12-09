# Capacity measurements

Every number: box, date, command, label. Sections are appended per spike or scenario; estimates are labelled.

## Spike 0a: ws-mem (cost of idle and active TLS WebSockets)

Box: Apple M2 Pro, 10 cores, 16 GB, macOS 26.6.1 (`Mac14,12`), rustc 1.100.0, release profile
(fat LTO), 2026-12-02. **macOS dev box, indicative only.** Server and load generator run on the
same machine over loopback, other agents were building and benchmarking at the same time (load
average 4-12), so CPU figures carry noise; user-space memory per socket is stable between runs.
These numbers do not prove Linux kernel memory, throughput or the 100k-socket target.

Code: `spikes/ws-mem` (bins `server`, `loadgen`; driver `scripts/bench.py`; raw results
`spikes/ws-mem/results/macos-*.jsonl`; Linux rerun in `spikes/ws-mem/RUN-ON-LINUX.md`).
Stack as in ARCHITECTURE section 3: tokio multi-thread, in-process tokio-rustls with aws-lc-rs
(rustls default key exchange including the ML-KEM hybrid unless stated), self-signed ECDSA P-256,
HTTP/1.1 only, `TCP_NODELAY`, jemalloc, one task per socket, bounded `mpsc<Bytes>(128)`, sharded
registry with `last_seen_s: AtomicU32` and one sweeper per shard (5 s, 30 s silence). Variants:

| Variant | Library and socket configuration |
|---|---|
| `axum-tuned` | axum 0.8.9 `WebSocketUpgrade` (tungstenite): read buffer 4 KiB, write buffer 0, `max_write_buffer_size` 64 KiB, message and frame 2 KiB |
| `axum-default` | the same code with tungstenite defaults (read and write buffer 128 KiB, 64 MiB messages) |
| `fastws` | fastwebsockets 0.10.0 on the same hyper 1 and rustls stack (split halves, see below) |

Heartbeat `p` every 10 s per socket, answered `n`. "RSS per socket" is
(server RSS with N sockets open and settled, minus RSS of the idle server at 0 sockets) / N, read
from the server's own `stats` line (cross-checked with `ps`, identical).

### Idle sockets: memory (heartbeat every 10 s)

Command: `python3 spikes/ws-mem/scripts/bench.py idle --variant <v> --n <N> --ramp 1000` (N up to
10k); `--ramp 1500..2000 --reuse-local-ports` for 20k and up. Idle window 20 s after 8 s settle.

| Variant | N | RSS per socket | jemalloc allocated per socket | jemalloc resident per socket |
|---|---|---|---|---|
| axum-tuned | 1,000 | 14.1 KB | 14.4 KB | 22.4 KB |
| axum-tuned | 5,000 | 16.8 KB | 14.6 KB | 16.7 KB |
| axum-tuned | 10,000 | 16.3 KB | 14.4 KB | 15.6 KB |
| axum-tuned | 20,000 | 16.1 KB | 14.4 KB | 15.1 KB |
| axum-tuned | 40,000 | 15.7 KB | 14.3 KB | 14.8 KB |
| axum-tuned | 58,000 | 15.6 KB | 14.4 KB | 14.7 KB |
| axum-default | 1,000 | 159.7 KB | 139.0 KB | 174.0 KB |
| axum-default | 5,000 | 157.3 KB | 138.4 KB | 166.6 KB |
| axum-default | 10,000 | 156.6 KB | 138.4 KB | 159.9 KB |
| fastws | 1,000 | 24.5 KB | 20.4 KB | 28.7 KB |
| fastws | 5,000 | 21.6 KB | 19.4 KB | 21.1 KB |
| fastws | 10,000 | 21.4 KB | 19.5 KB | 20.5 KB |

At 58,000 sockets the server RSS was 916 MB (tuned) and 1.58 GB at 10,000 sockets for
`axum-default`. All 58,000 handshakes succeeded (`failed=0`, `accept_errors=0`).

Reading: the socket configuration of ARCHITECTURE section 3 is worth a factor of about 10
(tungstenite's 128 KiB read buffer is allocated per socket). The transport floor (TLS state,
hyper/tungstenite state, task, 128-slot queue, registry entry) is about 16 KB per socket, below
the ~25 KB estimate in section 1, which also covers authenticated user state (not built yet).
fastwebsockets is 5 KB worse in this implementation, not better: no memory case for the swap.

Fan-out writes grow RSS by about 1.2-1.3 KB per socket (outbound queue blocks), at all three variants
(10k sockets: 170.9 MB to 183.7 MB for `axum-tuned`).

### Idle sockets: CPU of the heartbeat

Same runs, idle window with only heartbeats (server process CPU / frames received).

| Variant | N | Heartbeats per s | Server CPU | CPU per heartbeat (read, answer, write) |
|---|---|---|---|---|
| axum-tuned | 10,000 | 1,000 | 1.8 % of a core | 18 us |
| axum-tuned | 20,000 | 2,000 | 3.4 % | 17 us |
| axum-tuned | 58,000 | 5,800 | 8.4 % | 14.5 us |
| axum-default | 10,000 | 1,000 | 1.9 % | 19 us |
| fastws | 10,000 | 1,000 | 1.7 % | 17 us |

Estimate, not measured: 100k sockets at a 10 s heartbeat is 10k frames/s, about 15-18 % of one
core on this box.

### Active sockets: CPU per delivered frame (fan-out)

Command: `bench.py idle --variant <v> --n 10000 --ramp 1000 --fanout-k 5000 --fanout-interval-ms 100`.
Every 100 ms one pre-encoded 60 B `Bytes` is enqueued with `try_send` to the next 5,000 sockets
(50,000 delivered frames/s), after an idle window. CPU per frame is the server process CPU in a
20 s window minus the heartbeat CPU of the same window, divided by the frames written
(one TLS record and one `write` syscall each, write buffer 0). Zero queue-full closes.

| Variant | Delivered frames/s | Server CPU | CPU per delivered frame |
|---|---|---|---|
| axum-tuned | 50,000 | 57.5 % of a core | 11.2 us |
| axum-default | 50,000 | 66.8 % | 12.8 us |
| fastws | 50,000 | 58.9 % | 11.4 us |

fastwebsockets is within 3 % of tungstenite on CPU per frame; the large read buffer of the default
costs 14 % more CPU (cache footprint). Move-sized client messages (`bench.py idle --n 10000
--move-every 5`, 2,000 moves/s, answered with an ack): 10,000 sockets, RSS per socket 16.2 KB,
round trip p50 0.38 ms, p99 0.9 ms (client and server share the box).

### TLS handshake CPU

Command: `bench.py churn --variant <v> --workers 32 --secs 20 --reuse-local-ports [--no-pq]`.
32 workers open a connection (TCP, full TLS 1.3 handshake, no resumption, HTTP upgrade) and close
it. Server CPU per handshake is process CPU divided by completed TLS handshakes, including accept,
upgrade, close and all syscalls; the client saturates its own cores, so the latency percentiles
of this run are client-bound and not reported.

| Variant | Key exchange | Server CPU per handshake | Handshakes per core-second |
|---|---|---|---|
| axum-tuned | rustls default (ML-KEM hybrid) | 0.175 ms | 5,730 |
| axum-tuned | classical (X25519, P-256) | 0.156 ms | 6,420 |
| axum-default | rustls default | 0.180 ms | 5,540 |
| axum-default | classical | 0.158 ms | 6,330 |
| fastws | rustls default | 0.169 ms | 5,900 |
| fastws | classical | 0.154 ms | 6,490 |

The post-quantum hybrid costs about 12 % more handshake CPU. Estimate, not measured: a reconnect
storm of 100k sockets spread over 15 s (section 8) is 6.7k handshakes/s, about 1.1 cores here.

### What limited N, and what was not measured

- Limit reached: 58,000 sockets (all connected). 61,500 was attempted once and exhausted the
  system file table (`kern.maxfiles` 122,880; every loopback socket costs one fd in the client and
  one in the server, plus `kern.maxfilesperproc` 61,440 per process). That also made unrelated
  commands on the box fail with "too many open files in system" for a moment, so it was not
  repeated. `ulimit -n` was 1,048,576 and is not the binding limit on macOS.
- Ephemeral ports: macOS hands out about 16k per local address (`net.inet.ip.portrange` 49152-65535),
  independent of the destination port, so one source address capped at 16,353 connections even
  though the server listens on 8 ports. Loopback aliases need `sudo`. The load generator therefore
  binds explicit local ports with `SO_REUSEPORT` (`--reuse-local-ports`, 32,768 ports times 8
  server ports); a TIME_WAIT wait between runs avoids collisions.
- Not measured: kernel socket memory (macOS `netstat -m` pool did not move: it is a pre-sized
  pool, not per-socket accounting), softirq and NIC cost, throughput over a real link, behaviour
  with several source IPs and hosts, the Linux scheduler and epoll, 100k sockets, TLS ticket
  resumption, `tcp_notsent_lowat`, `SO_RCVBUF`/`SO_SNDBUF` effects, authenticated per-socket state.
- fastwebsockets variant: its `read_frame` is not cancel safe (issue 113), so the socket drives the
  split read and write halves as two futures of one task, the write half behind an async mutex;
  that is more machinery than the axum socket. The crate has no soundness advisory of its own.
  RUSTSEC-2026-0097 (issue 131) is about the `rand` crate, which it pulls at 0.8.8 (not run through
  `cargo audit` here). Open issues to read before any adoption: 145 (server accepts unmasked
  client frames), 103 (server role without `auto_apply_mask`), 142 (header parsing against the
  RFC), 87 (split), 112 (no security policy). Verdict: the spike gives no reason to leave
  axum/tungstenite; decide again only after the Linux run.
- All numbers are single runs of one configuration; no confidence intervals. Repeat on Linux before
  using any of them in an advertised capacity.

## Spike 0b: wal-layout (SQLite journal layout, writer API, BEGIN CONCURRENT; scenario S5)

Box: Apple M2 Pro, 10 cores, 16 GB, macOS 26.6.1, APFS on NVMe, rustc 1.100.0, release profile
(fat LTO), 2026-12-02. **macOS dev box, indicative only**: `fsync` and APFS differ from Linux
ext4/xfs, and other agents were building and benchmarking at the same time (load average 2 to 11,
recorded per run in the raw file), so every figure is one run on a noisy box. The relative shape
(pages dirtied, WAL bytes, checkpoint behaviour) is the result; absolute latencies will move on the
VPS (`spikes/wal-layout/RUN-ON-LINUX.md`).

Code: `spikes/wal-layout` (binary `arena-spike-wal-layout`, driver `run-all.sh`). Raw results, one
`RESULT` line per run with the command above it: `spikes/wal-layout/results/macos-m2pro-2026-12-02.txt`.
Commands are `target-wal/release/arena-spike-wal-layout run layout=<a|b> rate=<moves/s> games=<N>
epoch=<s> secs=60 [api=sqlx] [archive=false]`, run from the repo root. Stock SQLite is the one
bundled by rusqlite 0.43.0 / libsqlite3-sys 0.40.0 (SQLite 3.54.1); the BEGIN CONCURRENT rows use
the same code linked against SQLite 3.55.0 `begin-concurrent` (commit 71f1e0e7, library built
earlier by the quizz repo's `scripts/build-sqlite.sh`, linked through libsqlite3-sys's
`LIBSQLITE3_SYS_USE_PKG_CONFIG` env as in that repo's `.cargo/config.toml`; no production crate
touched).

### What was simulated

- 32 shard swap buffers (`Mutex<Vec<Rec>>`) filled by one open-loop producer thread, one loop
  iteration per millisecond. Writer thread(s) drain every 10 ms or at 2048 waiting records, then
  one `BEGIN IMMEDIATE` transaction per drain, multi-row INSERTs of 256/64/16/1 rows through
  cached statements. Pragmas as ARCHITECTURE section 6 (WAL, synchronous NORMAL, 4096 pages,
  `wal_autocheckpoint=0`, cache 128 MB, journal_size_limit 64 MiB, temp_store MEMORY); a second
  connection runs `wal_checkpoint(PASSIVE)` every second and `TRUNCATE` when the WAL passes 64 MB.
- "Moves/s" is the offered rate of Move records (plies). Games last 20 to 120 plies (mean 70), so
  in steady state **game ends = moves/s / 70** (14.3 per 1,000 moves: 71/s at 5k, 286/s at 20k,
  714/s at 50k; the brief's "one end per 40 s per 1,000 live games" is not consistent with any
  move rate, so the end rate is tied to the move rate instead, which fixes mean game length at
  live games x 70 / rate: 52 s for 15k games at 20k/s, 21 s for 15k at 50k/s, a stress case). Each
  end is folded into the drain transaction: `game` row (about 400 B), two `user_game` rows,
  read and update of two `rating` rows (100k users, 3 perfs, `WITHOUT ROWID`), plus the layout's
  own end handling. A's offered records/s also include Create and End (+3 %) and one Snapshot per live
  game per epoch (750 to 2,000 per second at a 20 s epoch, 4 to 40 % more records depending on load).
- Layout A: `journal_0` / `journal_1(seq INTEGER PRIMARY KEY, game_id, kind, ply, payload)`, no
  index, `DELETE FROM journal_old` (no WHERE) at rotation, ids `(secs << 17) | scrambled counter`.
  Layout B: `live_move(game_id, ply, mv, clk, recv_ms, PRIMARY KEY(game_id, ply)) WITHOUT ROWID`
  and `live_game`, random 62-bit ids, rows deleted per game at its end, prefilled with the live
  games before the run. Archive tables are identical (B's `game` key is the random id too).
- Window: 60 s after a warm-up of two epochs (A) or 5 s (B); A ran with a 20 s rotation unless
  stated. **commit** = wall time from the start of the drain (rotation `DELETE`, if any,
  included) to `COMMIT` returned. **journal_age** = age of the oldest record of the batch when its
  commit returned, one sample per commit (the peak of the sawtooth; floor about 10 ms from the
  drain interval; the shed thresholds are 250 ms and 2 s). **WAL bytes** = frames appended
  (`wal_hook`) x 4120 B, so checkpoint writes to the main file are not counted. **CPU** = thread
  CPU of the writer thread divided by run wall time.

### Layout A vs B (rusqlite, `BEGIN IMMEDIATE`, W = 1, game-end transactions on)

| Offered moves/s / live games | Layout | Achieved moves/s | Commit ms p50 / p99 / max | journal_age ms p50 / p99 / max | WAL frames per commit | WAL MB per 1k moves | WAL MB/s | Writer CPU (cores) | TRUNCATE ckpts in 60 s (p50 / max ms) | Max WAL MB | Recovery ms (rows read) | DB MB |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 5k / 15k | A | 5000 | 0.1 / 0.4 / 26.7 | 10.7 / 15.1 / 37.1 | 10 | 0.74 | 4 | 0.01 | 1 (9.8 / 9.8) | 64 | 65 (236k) | 26 |
| 5k / 15k | B | 4999 | 0.5 / 3.2 / 28.6 | 10.7 / 16.3 / 42.2 | 76 | 5.46 | 27 | 0.04 | 24 (16.8 / 24.3) | 66 | 84 (534k) | 32 |
| 5k / 40k | A | 4999 | 0.1 / 0.6 / 22.8 | 10.8 / 12.8 / 34.6 | 12 | 0.87 | 4 | 0.01 | 3 (12.0 / 15.7) | 64 | 100 (287k) | 34 |
| 5k / 40k | B | 5000 | 0.5 / 1.9 / 42.4 | 11.4 / 16.3 / 52.5 | 77 | 5.51 | 28 | 0.05 | 24 (24.9 / 31.8) | 66 | 225 (1.42M) | 58 |
| 20k / 15k | A | 19999 | 0.2 / 1.1 / 23.4 | 11.3 / 12.8 / 34.6 | 27 | 0.50 | 10 | 0.02 | 9 (17.6 / 19.0) | 65 | 198 (853k) | 54 |
| 20k / 15k | B | 19998 | 1.7 / 26.9 / 60.8 | 13.3 / 40.5 / 71.1 | 317 | 5.21 | 104 | 0.14 | 87 (25.8 / 39.4) | 76 | 98 (628k) | 44 |
| 20k / 40k | A | 19999 | 0.3 / 1.2 / 41.8 | 11.7 / 15.5 / 56.7 | 32 | 0.53 | 11 | 0.02 | 9 (19.1 / 22.6) | 65 | 272 (904k) | 62 |
| 20k / 40k | B | 20000 | 1.9 / 45.7 / 74.2 | 13.6 / 58.8 / 85.4 | 335 | 5.38 | 108 | 0.16 | 88 (38.5 / 53.1) | 74 | 219 (1.44M) | 71 |
| 50k / 15k | A | 50002 | 0.5 / 1.8 / 79.3 | 12.0 / 16.3 / 89.5 | 68 | 0.45 | 22 | 0.05 | 19 (26.1 / 33.2) | 66 | 492 (2.09M) | 111 |
| 50k / 15k | B | 50005 | 4.0 / 48.9 / 673.6 | 15.1 / 63.9 / 765.2 | 760 | 4.79 | 239 | 0.33 | 166 (33.2 / 588.1) | 91 | 97 (630k) | 59 |
| 50k / 40k | A | 50000 | 0.6 / 2.1 / 61.1 | 11.3 / 18.9 / 74.6 | 66 | 0.45 | 23 | 0.05 | 20 (35.2 / 56.5) | 66 | 592 (2.14M) | 118 |
| 50k / 40k | B | 49769 | 4.6 / 73.9 / 485.9 | 16.0 / 103.8 / 605.2 | 900 | 5.04 | 252 | 0.38 | 175 (50.5 / 423.3) | 109 | 253 (1.65M) | 95 |

Journal only (`archive=false`: no game-end transaction), same window:

| Offered moves/s / live games | Layout | Achieved moves/s | Commit ms p50 / p99 / max | journal_age p99 ms | WAL frames per commit | WAL MB per 1k moves | WAL MB/s | Writer CPU | TRUNCATEs in 60 s |
|---|---|---|---|---|---|---|---|---|---|
| 20k / 15k | A | 19997 | 0.1 / 0.2 / 3.1 | 15.1 | 6 | 0.10 | 2 | 0.01 | 0 |
| 20k / 15k | B | 19997 | 1.6 / 13.8 / 52.2 | 28.6 | 294 | 4.80 | 96 | 0.13 | 78 |
| 50k / 40k | A | 50002 | 0.2 / 0.9 / 4.8 | 15.2 | 9 | 0.06 | 3 | 0.02 | 1 |
| 50k / 40k | B | 50012 | 4.0 / 51.0 / 212.9 | 67.7 | 768 | 4.75 | 237 | 0.33 | 165 |

Above the target load (150k moves/s offered, 40k games, one run each, 20 s window):
A sustained 149,965 moves/s (commit p99 63.5 ms, 0.16 cores); B reached 141,131 moves/s (94 %),
commit p50 83 ms / p99 405 ms, journal_age p99 708 ms, 0.79 cores, and the WAL grew to 7.2 GB
because TRUNCATE could not keep up. A at 400k moves/s: 400,098 moves/s achieved, commit p99 97.8 ms.

### Findings (layout)

- Both layouts keep up with 50k moves/s on this box (achieved within 0.5 % of offered; B at
  50k / 40k ended 0.5 % short). The difference is page dirtying: B touches about one 4 KB page per
  move (random `(game_id, ply)` keys; 317 to 900 WAL frames per 10 ms commit) while A rewrites the
  last page or two of the journal per commit (6 to 9 frames journal only). WAL bytes per 1,000
  moves: A 0.06 to 0.10 MB journal only, 0.45 to 0.87 MB with the game-end transactions (their
  random `user_game` / `rating` / `game` pages are 80 to 87 % of A's WAL); B 4.75 to 5.5 MB. At
  50k moves/s that is about 23 MB/s for A against 240 to 250 MB/s for B (WAL only; B's checkpoints
  also write the many distinct dirty pages to the main file, not measured).
- Consequences on B: writer CPU 6 to 8 times A's (0.33 to 0.38 cores at 50k), commit p99 27 to 74
  ms against 1.1 to 2.1 ms at 20k to 50k, commit max 486 to 674 ms at 50k, 87 to 175
  TRUNCATE checkpoints per minute against 9 to 20, and `journal_age` p99 40 to 104 ms against 13
  to 19. A's `journal_age` p99 stays within 3 to 9 ms of the 10 ms drain interval; at 50k its
  worst case with a 20 s rotation was 75 to 122 ms. The 250 ms shed threshold would fire on B at 50k, not on A.
- The checkpoint policy of section 6 is needed, not decoration: with TRUNCATE disabled the
  PASSIVE-only WAL never restarted and reached 0.95 GB in 100 s at 20k and 2.2 GB at 50k (A). With
  it the WAL stays at about 64 MB and A's TRUNCATE costs 10 to 56 ms (p50 10 to 35 ms) every 3 to
  7 s without a visible commit-latency effect (A commit p99 at most 2.1 ms).
- Recovery (read old then new table, rebuild per-game state; warm OS cache, so a lower bound):
  A 0.07 to 0.59 s for 0.24M to 2.14M rows at 20 s rotation (about 4M rows/s), recovered
  exactly the live games (15,000 or 40,000) in every run; B 0.08 to 0.25 s for 0.53M to 1.65M rows
  (its rows scale with live games x mean ply, A's with rate x 2 x rotation period). A restart
  needs well under a second at 50k moves/s with a 20 s rotation, 3.2 s with 60 s (6.25M rows).
- Rotation `DELETE FROM journal_old`: alone, a 1M-row table (34 MB) took 13 ms and wrote 11 WAL
  frames, a 3M-row table (105 MB) 50 ms and 29 frames
  (`delete-bench rows=1000000|3000000`, warm cache). In the runs it was slower and variable,
  because the table pages are spread over the WAL and file and compete with checkpoints:

| Rotation | Offered / live games | Rows deleted (max) | Delete ms (p50 / max of the rotations in the window) | Writer stall seen as commit max ms |
|---|---|---|---|---|
| 20 s | 20k / 15k | 429k | 5.5 / 6.2 (repeat 6.7 / 11.3) | 23 |
| 20 s | 20k / 40k | 454k | 39.7 / 41.4 | 42 |
| 20 s | 50k / 15k | 1.05M | 75.6 / 79.0 | 79 |
| 20 s | 50k / 40k | 1.08M | 13.8 / 14.4 (repeat 107.7 / 110.1) | 61 (repeat 112) |
| 60 s | 20k / 15k | 1.25M | 112.6 / 112.6 | 122 |
| 60 s | 50k / 40k | 3.13M | 268.9 / 268.9 | 270 |

  A 60 s rotation at 50k moves/s stalls the writer for 270 ms, above the 250 ms shed threshold; a
  20 s rotation keeps the worst stall at about 110 ms.

### Writer API: rusqlite against sqlx (layout A, same SQL, W = 1)

sqlx 0.9.1 (`SqliteConnection`, one connection, statement cache, its own worker thread; SQL text
must be `'static`, so each distinct statement is leaked once) against rusqlite 0.43.0
(`prepare_cached`), both on a dedicated OS thread driven by a current-thread tokio runtime.
CPU for sqlx is the whole process minus producer and checkpointer threads (the SQLite calls run on
sqlx's worker thread); rusqlite's two CPU figures are equal.

| Offered moves/s / games | API | Achieved moves/s | Commit ms p50 / p99 / max | journal_age ms p50 / p99 / max | CPU cores writer thread / writer path | Largest batch | Load avg at start |
|---|---|---|---|---|---|---|---|
| 20k / 15k | rusqlite | 19999 | 0.2 / 1.1 / 23.4 | 11.3 / 12.8 / 34.6 | 0.02 / 0.02 | 491 | 4.4 |
| 20k / 15k | sqlx | 19995 | 0.6 / 5.7 / 40.2 | 11.5 / 20.3 / 68.5 | 0.02 / 0.05 | 916 | 3.2 |
| 20k / 15k (repeat) | rusqlite | 20002 | 0.3 / 2.0 / 41.5 | 11.8 / 13.9 / 53.6 | 0.03 / 0.03 | 892 | 6.9 |
| 20k / 15k (repeat) | sqlx | 20003 | 1.0 / 4.7 / 43.3 | 12.4 / 16.3 / 53.3 | 0.03 / 0.08 | 908 | 6.4 |
| 50k / 40k | rusqlite | 50000 | 0.6 / 2.1 / 61.1 | 11.3 / 18.9 / 74.6 | 0.05 / 0.05 | 3244 | 4.6 |
| 50k / 40k | sqlx | 50000 | 1.1 / 3.8 / 88.4 | 11.9 / 20.4 / 98.6 | 0.03 / 0.10 | 4739 | 2.5 |
| 50k / 40k (repeat) | rusqlite | 49995 | 0.8 / 4.5 / 111.6 | 12.3 / 18.6 / 121.9 | 0.07 / 0.07 | 5926 | 5.4 |
| 50k / 40k (repeat) | sqlx | 49996 | 2.0 / 15.6 / 123.6 | 13.2 / 50.4 / 156.2 | 0.05 / 0.16 | 6608 | 6.2 |
| 150k / 40k | rusqlite | 149965 | 1.6 / 63.5 / 165.4 | 12.6 / 80.4 / 185.3 | 0.16 / 0.16 | 26197 | 5.5 |
| 150k / 40k | sqlx | 150055 | 3.4 / 65.5 / 174.6 | 14.0 / 86.3 / 227.9 | 0.10 / 0.32 | 27519 | 5.2 |
| 400k / 40k | rusqlite | 400098 | 2.1 / 97.8 / 715.6 | 6.4 / 132.5 / 895.8 | 0.39 / 0.39 | 297360 | 6.6 |
| 400k / 40k | sqlx | 432807 (draining a backlog) | 102.6 / 2454 / 2454 | 201 / 4197 / 4197 | 0.27 / 0.74 | 1026789 | 7.2 |

- Throughput: no gap up to 150k moves/s (three times the 50k target); at 400k rusqlite kept up
  (commit p99 98 ms) and sqlx fell behind (journal_age p50 201 ms, backlog of 1M records). The
  sqlx ceiling is therefore between 150k and 400k, about 3 to 8 times the target.
- Tail: sqlx adds 2.7 to 4.6 ms at the 99th percentile at 20k, and 1.8 to 3.5 times rusqlite's
  commit p99 at 50k (3.8 and 15.6 ms against 2.1 and 4.5 ms); `journal_age` p99 differs by 1.5 to
  32 ms. Writer-path CPU is 2 to 3 times (0.10 to 0.16 cores against 0.05 to 0.07 at 50k).
  Run-to-run noise on this box is of the same size as the first difference (the two rusqlite
  repeats differ by 0.9 to 2.4 ms at p99).

### BEGIN CONCURRENT (SQLite 3.55.0 begin-concurrent build, layout A, rusqlite)

Writers are pinned per game through the shards (32 shards over W writers), each with its own
connection; a batch that gets `SQLITE_BUSY_SNAPSHOT` rolls back and is retried whole. W = 4 uses
one journal table pair per writer (shared tables cannot rotate safely) except where stated.

| Mode / writers / tables | TRUNCATE at 64 MB | Offered moves/s / games | Achieved moves/s | Commit ms p50 / p99 / max | journal_age ms p99 / max | Busy retries | Writer thread CPU | Max WAL MB |
|---|---|---|---|---|---|---|---|---|
| IMMEDIATE, 1, shared | on | 20k / 15k | 20001 | 0.2 / 1.2 / 23.6 | 15.3 / 37.0 | 0 | 0.02 | 65 |
| CONCURRENT, 4, per writer | on | 20k / 15k | 17027 | 0.1 / 5304 / 10800 | 5365 / 16181 | 797 | 0.05 | 229 |
| CONCURRENT, 4, shared (no rotation) | on | 20k / 15k | 10015 | 0.2 / 26821 / 26821 | 32056 / 32056 | 668 | 0.06 | 149 |
| CONCURRENT, 4, per writer | on | 50k / 40k | run aborted: `SQLITE_BUSY` after the 5 s busy timeout | | | | | |
| IMMEDIATE, 1, shared | off | 20k / 15k | 19998 | 0.4 / 3.4 / 72.3 | 15.4 / 82.6 | 0 | 0.04 | 945 |
| CONCURRENT, 4, per writer | off | 20k / 15k | 20000 | 0.2 / 2.3 / 128.4 | 14.2 / 157.9 | 1096 | 0.06 | 1165 |
| IMMEDIATE, 1, shared | off | 50k / 40k | 49997 | 0.8 / 5.8 / 62.3 | 17.3 / 95.1 | 0 | 0.07 | 2203 |
| CONCURRENT, 4, per writer | off | 50k / 40k | 50001 | 0.3 / 4.4 / 377.5 | 16.3 / 388.0 | 2722 | 0.10 | 2613 |
| IMMEDIATE, 1, shared | off | 400k / 40k | 398701 | 2.2 / 53.5 / 1766 | 112 / 2148 | 0 | 0.38 | 5270 |
| CONCURRENT, 4, per writer | off | 400k / 40k | run aborted: `SQLITE_BUSY_SNAPSHOT` after 200 consecutive retries of one batch | | | | | |

- With the section 6 checkpoint policy CONCURRENT is unusable: `wal_checkpoint(TRUNCATE)` waits for
  the readers that open BEGIN CONCURRENT transactions pin, runs into the 5 s busy timeout (8 of
  9 TRUNCATEs returned busy in the 20k run) and the writers stall with it.
- With TRUNCATE off, CONCURRENT W = 4 matches IMMEDIATE W = 1 on throughput and p50 and is worse on
  tails (commit max 128 and 378 ms against 72 and 62 ms) with 1,096 and 2,722 retries; the
  single writer is nowhere near saturated (0.04 to 0.07 cores), so there is no headroom to win.
  At 400k moves/s, where W = 1 still carried the load (399k), W = 4 livelocked on conflicts: even
  with per-writer journal tables the writers still conflict (likely on the shared `game`
  append and the rating and `user_game` pages; not isolated), and with shared journal tables
  every writer appends to the same rightmost page.
- Conclusion for ARCHITECTURE section 6: no BEGIN CONCURRENT; W = 1 `BEGIN IMMEDIATE` on stock
  SQLite.

### Recommendation

- **Layout A** (rotating append-only journal) with the section 6 checkpoint policy; not B.
- **Batch**: keep the drain at 10 ms or 2048 records with 256/64/16/1-row inserts. At 5k to 50k
  moves/s the timer fires first (60 to 760 records per commit); the 2048 cap only binds above
  about 200k records/s (150k run: 1.9k per commit). Commit p99 stayed at or under 2.1 ms (A, 50k),
  writer CPU at 0.05 cores. Other batch sizes and drain intervals were not swept.
- **Rotation period**: 20 s (rotation stall at most about 110 ms at 50k moves/s, recovery under
  0.6 s at 50k / 40k games) rather than 60 s (270 ms stall at 50k/s, 3.2 s recovery). The price is
  one Snapshot per live game per 20 s (up to 2,000 per second at 40k games, which is 4 to 40 %
  more records depending on load); 10 s and 30 s were not run.
- **Writer API**: sqlx. At the 50k target it matches rusqlite on throughput (and until 150k), the
  commit p99 is 4 to 16 ms against 2 to 5 ms and `journal_age` p99 20 to 50 ms against 19 ms, far
  from the 250 ms shed threshold; the gap is not material by the 15 % / visible-tail test. Revisit
  if S2 on the VPS shows `journal_age` p99 above 100 ms at 50k, or if the writer's CPU matters (sqlx
  costs 2 to 3 times).
- **Writer mode**: `BEGIN IMMEDIATE`, W = 1, stock bundled SQLite.

### Not measured or caveats

- Linux `fsync`, ext4/xfs and the VPS disk; bytes actually written to the device (WAL frame bytes
  only; checkpoint writes to the main file are not counted, which understates B most); cold-cache
  recovery (the figures are warm and a lower bound); `kill -9` recovery (S4).
- Single runs on a loaded box; the sqlx-against-rusqlite gap at 50k and the 20 s rotation deletes
  (5.5 to 110 ms for 0.4 to 1.1M rows) vary between repeats by as much as the effects reported.
- Glicko-2 is replaced by a toy rating update (same row reads and writes, no maths); archive
  payloads are filler bytes of the right size; a single producer thread stands in for 32 shard
  loops; the producer's `Rec` allocations are not part of the writer cost.
- BEGIN CONCURRENT with W = 2, `wal2` journal mode, and a smaller `wal_checkpoint(RESTART)`
  policy were not tried. The begin-concurrent library was taken from the existing build in the
  quizz repo (the same script and pinned commit), not rebuilt here.

## Shard move path: exact-size frames (slice 6 fix, 2026-12-02)

Command: `cargo test --release -p arena-server --test bench_move -- --ignored --nocapture`, five
runs each, `ShardCore::step_into` only (no sockets), 2,000 games, 119,372 moves, two recipients per
frame, reused `Effects`. Box: Apple M2 Pro, macOS (Darwin 25.6.0), release profile.

| frame encoding | ns per move, five runs | median |
|---|---|---|
| `BytesMut::split().freeze()` of a 16 KiB block (before) | 464, 502, 476, 471, 460 | 471 |
| scratch `BytesMut` + `Bytes::copy_from_slice` (after) | 486, 496, 477, 478, 479 | 479 |

The difference of the medians is +1.7 % (inside the run-to-run spread of about 9 %), well below the
10 % bound. What the change buys is memory, and that is checked by a test, not measured:
`a_queued_frame_pins_exactly_its_own_bytes` (`src/shard/engine_tests.rs`) takes each queued
frame back as a `BytesMut` (possible only when the frame owns its allocation) and asserts its
capacity equals its length, so N queued frames pin the sum of their sizes. With the old encoding
a queued frame pinned a whole 16 KiB block, so a slow socket holding about 128 frames pinned
about 2 MiB (arithmetic, not measured). Not measured: the cost of the allocator calls under real
load (jemalloc, 6 cores), which a soak at the D-20 goal size would show.

## Remote load test on a capped VPS (2026-12-02)

**Setup.** Server: release build from CI (`release-linux-x86_64`), unit
`deploy/test-node/arena-test.service` on a shared OVH VPS in London (4 vCPU, 7.7 GB RAM, Ubuntu,
other tenants running), capped by systemd at `CPUQuota=200%`, `MemoryHigh=2800M`,
`MemoryMax=3G`, no swap; 16 shards. The config from `arena-bot gen-config` lifts the per-IP,
new-connection and lobby rate limits, so **abuse limits were not exercised**. Load: `arena-bot run
games --attach` on a separate OVH UK1 `d2-8` (4 vCPU, 8 GB) in the same region, ws ping p50
0.4-0.6 ms. Bots seek through the lobby (pairs of users ask for the same time control, so the
pairing pools stay tiny), 70 % rated, think time median 1.5-2 s, at most 100 plies. Server side
sampled every 10 s from `/proc`, the cgroup and `/metrics`. Every run ends with the ledger
verifier (checks a to h).

### Ladder (build 30886c5, `--think-median-ms 1500`, 2000 for the last step)

| live games / sockets | games played | server RSS peak | server CPU (avg) | move round trip p50 / p99 / max | verify |
|---|---|---|---|---|---|
| 1,000 / 2,000 | 2,218 | 62 MB | 0.15 core | 0.6 / 2.0 / 517 ms | 0 violations |
| 2,000 / 4,000 | 4,663 | 108 MB | 0.31 core | 0.6 / 5.1 / 855 ms | 0 violations |
| 3,000 / 6,000 | 7,259 | 152 MB | 0.32 core | 0.6 / 98 / 1,856 ms | 0 violations |
| 5,000 / 10,000 | 13,598 | 238 MB | 0.45 core | 0.6 / 3.1 / 38 ms | 0 violations |

At 5,000 games: 1,277 acknowledged moves/s, journal age max 14 ms, commit p99 2 ms, cgroup CPU
throttling 0, no connect failure. The 98 ms p99 of the 3,000 step was a short burst that did not
recur at 5,000; not explained. The ceiling was not found: 5,000 games used about a quarter of the
two-core cap. Bandwidth, one 20 s window at about 4,950 games (bot host NIC counters, TLS
included): 10.9 Mbit/s server to bots, 8.1 Mbit/s bots to server, about 2 KB/s per game.

### Soak (build 30886c5, 2.1 h)

`--games 3000 --duration-s 7200 --think-median-ms 2000 --reconnect-prob 0.05`: 162,489 games,
8.7 million acknowledged moves, 466,414 connects (460,414 reconnects), 0 connect failures, move round
trip p50 0.5 ms, p99 2.0 ms, max 3.3 s (one outlier, not explained), journal age max 37 ms,
0 violations. After a 20 % warm-up: RSS 160 → 166 MB (slope -0.45 MB/h), fds flat at about
5,975, threads flat at 10, throttling 0. The cgroup memory grew 248 → 297 MB; at the end it was
62 MB anonymous and 88 MB file cache while the database grew 14.6 → 81 MB, so the growth is page
cache. No leak trend in memory, fds or threads. Not explained: after the run, with 0 games live,
RSS was 351 MB of which 291 MB file-backed (`RssFile`) and 60 MB anonymous; it appeared while the
verifier read the archive back, and it is larger than the 85 MB database file.

### Crash and restart (builds ccc5ceb / 0a03870 bot, then 0a31533)

| run | live games at the signal | back ready | recovered | games verified | violations |
|---|---|---|---|---|---|
| SIGKILL (verifier 0a03870) | about 2,000 | 3 s | 1,981 | 6,003 | 0 |
| SIGTERM (build 0a31533, D-51 freeze) | about 2,000 | 6 s | 1,977 | 6,024 | 0, no unfinished player |

"Back ready" counts from the signal and includes `RestartSec=2`; recovery itself (journal read
to accepting connections) took 0.3-0.4 s for about 2,000 live games. The kill is sent over ssh, and
the real death was 2.9 s after the time read on the bot host: the verifier bounds it by the first
burst of server-initiated closes (`arena-bot verify` prints both). Earlier runs on build ccc5ceb
found 5 `clock-mismatch` (moves acknowledged between the recorded time and the real death, lost
and replayed) and, on SIGTERM, one game drawn during the drain whose `end` never reached its
players; both led to fixes (bot 0a03870, D-51). The archive answer of D-51 saw 0 requests on the
node (nothing ended unseen); it is covered by `tests/store_server.rs` only.

Not measured here: abuse limits, large audiences (spectators), many players with mixed ratings
waiting in the lobby, REST reads under load, the backup at a season's database size, a box
without other tenants.

## Audience and seasons (slice 9a, 2026-12-05)

**Guests watching, local loopback run** (`arena-bot run audience`, MacBook with 10 cores, server and
bot on one machine, so the fan-out times compare one clock with itself). 30 rated games, 200
guests on one game and 200 spread over the others, 60 s, then a cap probe and a 10 s `/pub` probe:

| Check | Result |
|---|---|
| `v` order violations, 4408 closes | 0, 0 |
| Fan-out from the move's `ts` to a guest, hot game | p50 7.2 ms, p99 20.0 ms |
| Fan-out, all games | p50 6.1 ms, p99 14.3 ms |
| Join storm, 200 guests | all got `full`, p99 8 ms |
| Cap probe, 100 over the cap | exactly 100 refused |
| `/pub` probe, 2,000 requests | all 200, p99 4.1 ms, 16 store reads (34 allowed) |
| Players' move round trip | p99 3.1 ms |
| Games archived, verifier violations | 43 of 43, 0 |

This proves the path works end to end and nothing more. CI runs the size that matters on every push (stress job, step "S8 audience"): 300 games, 1,000 guests on one game and 2,000 spread, 240 s. It passes only with hot-game fan-out p99 under 250 ms, overall under 500 ms, the players' ack p99 within 1.5 times the S2 run, every guest of the join storm served within 2 s, and store reads within the refresh rate. First CI run (run 47484966679, GitHub `ubuntu-latest`, 4 CPUs, loopback, 410 s):

| Check | Result |
|---|---|
| Guests | 1,000 on the hot game and 2,000 spread (peak 3,000), 778,304 frames received |
| `v` order violations, 4408 closes, refused | 0, 0, 0 |
| Fan-out, hot game | p50 10.2 ms, p99 16.4 ms |
| Fan-out, all games | p50 6.1 ms, p99 16.4 ms |
| Join storm, 1,000 guests in 10 s | all got `full`, p99 7 ms |
| Cap probe, 100 over the cap | exactly 100 refused |
| `/pub` probe, 4,000 requests at 200/s | all 200, p99 1.0 ms, 16 store reads (50 allowed) |
| Games | 1,171 created and archived, 0 verifier violations |
| Players' move round trip | p99 0.8 ms (S2 games run alone: 0.3 ms) |
| Server | peak RSS 95 MB, 28.7 s of CPU over the run, `journal_age` max 11 ms |

The round-trip comparison failed that run at 3.0 times the S2 p99. Both values are under 1 ms, so the ratio measured scheduling noise; the check now also passes within 5 ms of the baseline (`arena-bot compare --slack-ms`). The guest caps (3,000 sockets, 2,000 per game) are still estimates until a run on the VPS.

**Season replay** (ignored test `season_replay_of_200k_archived_games`, release build, MacBook):

| Step | Time |
|---|---|
| Build 200,000 archived games | 816 ms |
| Season cursor (covering index `game_by_end`) | 2.8 to 5.3 ms |
| Full replay, 41 pages of 5,000 | 266 ms (about 6.5 ms a page) |

A season of 200,000 games is folded again in well under a second at start. The public endpoints answer `503 warming` until it is done.

## Freeing players at the commit of their game's End (D-59, 2026-12-09)

Command: `cargo test -p arena-server --test lobby_e2e players_are_free_by_the_time_they_read_end
-- --nocapture`, three runs, debug profile, real SQLite store in a temp directory, real TLS
WebSocket clients on loopback, 4 shards, the default 10 ms writer tick. Each run plays 10 casual
games (paired by the lobby, aborted at ply 0) and times `abort` sent to `end` received; when `end`
arrives the test asserts both players are already out of the `LiveSet` and that an immediate
`seek` is answered `seek-ok`. Box: Apple M2 Pro, macOS (Darwin 27.2.0).

| run | min | p50 | max |
|---|---|---|---|
| 1 | 9.6 ms | 10.8 ms | 12.1 ms |
| 2 | 7.9 ms | 9.9 ms | 13.5 ms |
| 3 | 9.5 ms | 10.2 ms | 11.6 ms |

The wait is the writer tick plus one commit: the same commit releases the `end` frame and frees
the players, so a client that waits for `end` sees no extra delay. Not measured: the gap under a
backlog on the VPS (`journal_age`, normally under 250 ms before shedding starts), which bounds it.

## The feed page with moves (`/api/v1/feed?moves=1`, 2026-12-09)

`cargo test -p arena-store --release --test throughput feed_page -- --ignored --nocapture`, on an
Apple M2 Pro (10 cores, 16 GB, macOS 27.2.1), local SSD. The store holds 2,000 archived games of
80 plies each; one round reads a full page of 200 games with `Reader::feed_games` (summary
columns plus the archive, decoded) and the same page with `Reader::feed` (summaries only), at
cursors spread over the feed; 20 rounds, mean per page, three runs.

| Run | `moves=1` page | Summary page |
|---|---|---|
| 1 | 0.76 ms | 0.65 ms |
| 2 | 0.81 ms | 0.74 ms |
| 3 | 0.60 ms | 0.54 ms |

The moves add about 0.1 ms to a page that holds one read slot either way, against 200 separate
`games/{id}` reads (200 slots) for the same data. Not measured: the JSON encoding of the page in
the handler and the VPS figure (a warm page cache is assumed in both columns).

## To measure on the VPS (not measured; nothing here is a claim)

Record each with the command, box, date and numbers.

- The worst-case `VACUUM INTO` time (`backup.rs`, `Reader::backup_to`) at the expected database size
  (the archive after a season, plus both journal tables), with the writer at the goal load: how long
  it takes, how long TRUNCATE stays paused and how large the WAL grows meanwhile, and its effect on
  `journal_age`.
- The graceful shutdown duration (`TimeoutStopSec=45` is sized from limits, not measured) at
  the goal size: drain, snapshots, final flush, TRUNCATE.
- The start-up recovery time against the journal size (`TimeoutStartSec=300` is a bound, not a
  measurement).
- Catch-up after an outage: records per second written in slices of `journal.max_batch_records`
  and the slice's commit time.
- Free space needed by a backup against the real `VACUUM INTO` output size (the 2x rule is a margin).

