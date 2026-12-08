# Architecture (v1, Opus-advised 2026-12-02)

A standalone Rust game server for live chess. It runs on its own box, keeps every live game
in memory and uses SQLite as a journal plus archive. It has no accounts: a client app (the
SvelteKit portal) signs short-lived join tickets. Reference box: 6 vCPU, 12 GB RAM, 1 Gbit/s,
NVMe, Linux. Goal in order: correct games and clocks, then games and sockets per core and per
GB, then features. Earlier archived design: `chess-arena/docs/archive/own-platform/`.

## 1. Targets (each proved by `arena-bot`, see `docs/CAPACITY.md`)

| Metric                                         | Target       |
| ---------------------------------------------- | ------------ |
| Concurrent sockets (estimate, to be measured)  | 100-150k     |
| Concurrent live blitz/bullet games (estimate)  | 40-60k       |
| Move handling server side (recv_at to enqueue) | p99 < 10 ms  |
| Move round trip on the wire, same region       | p99 < 50 ms  |
| `journal_age` p99                              | < 50 ms      |
| Idle authenticated socket                      | ~25 KB, budget 40 KB |
| Live game in memory                            | ~1 KB typical, <= 2.5 KB worst |

**First goal (D-20, owner, 2026-12-02): host about 5,000 concurrent live games reliably** (about
10-12k sockets with players, spectators and the portal); if that is not reachable yet, 2,000-3,000
concurrent games is an acceptable first release. The ceilings above are headroom, not a promise
and not what v1 optimises for. Reliability wins over micro-optimisation: a memory or CPU saving is
built only if the soak test (S2 at the goal size, for hours) shows a need. Success is: the goal
number of games for 4 hours with the move p99 targets held, no lost acknowledged move, a
`kill -9` restart that resumes every game, and a graceful deploy that reconnects everyone.

Measured memory (Opus research, macOS release build, 2026-12-02): a live game costs about 1.7 KB
(40 moves) to 2.6 KB (80 moves) of game state (the earlier "~1 KB" row was wrong). Each game also
holds two sockets at about 16 KB each, so game state is about 5 % of per-game memory: sockets
dominate, and 5,000 games need roughly 0.2 GB in total. Memory is not the limit at this goal.

Advertised capacity = 60 % of the last load step where every target held and CPU < 70 %.
All numbers above are estimates until a measurement replaces them.

## 2. Concurrency model: fixed shards (D-01)

- `S = 32` game shards (power of two), each one tokio task on a multi-thread runtime with one
  worker per core. A shard owns a `Slab<Game>` and a deadline heap. `shard = mix(game_id) & 31`.
- The shard core is a pure function `fn step(&mut ShardCore, now_cs: u64, Input) -> Effects`
  with no I/O, so it can be driven by a deterministic simulation. The async wrapper batches
  with `recv_many(256)`.
- One tokio task per socket (TLS, WebSocket, parsing, bounded outbound queue). It caches
  `(shard_tx, slab_key, gen)` for the games it plays.
- Move path: socket reads, stamps `recv_at`, sends `Cmd::Move` to the shard. The shard checks
  turn, legality (shakmaty), clock and lag, termination, encodes the frame once into a reused
  scratch `BytesMut` and copies it out with `Bytes::copy_from_slice` (one exact allocation per
  frame, shared by every recipient through its refcount; freezing a split of one big block would
  make every queued frame pin the whole block, about 2 MiB behind a slow reader), pushes `Bytes`
  clones to both players' queues and to one lazy per-game `broadcast` for spectators, and appends
  a `JournalRec` to its swap buffer. The ack never waits for SQLite or for any other shard.
- Not used: task-per-game actors (a task, an mpsc and a `Sleep` per game, not simulatable),
  thread-per-core runtimes (sqlx needs tokio, rustls on io_uring is immature, the 1 Gbit NIC
  caps throughput first).
- Expected first bottlenecks: packets per second, softirq and per-recipient syscalls in bullet
  peaks; then TLS handshake CPU in a reconnect storm.

## 3. Socket layer (D-02)

- axum 0.8 `WebSocketUpgrade` (tungstenite) on tokio-rustls with the aws-lc-rs provider, ECDSA
  P-256 certificate, TLS in process, HTTP/1.1 only on the WS listener. REST and metrics are on a
  separate listener.
- Tungstenite config: read buffer 4 KiB (default is 128 KiB), write buffer 0,
  `max_write_buffer_size` 128 KiB or more (a `full` of an 18,000-ply game is about 90 KB,
  `docs/PROTOCOL.md`), inbound `max_message_size` and `max_frame_size` 2 KiB, `TCP_NODELAY`.
- Backpressure: each socket has a bounded `mpsc<Bytes>` (128 frames) and a byte budget (256 KiB,
  `limits.outbound_queue_bytes`; 128 frames of a long game's `full` would be 11 MB). `try_send`
  failure on either closes the socket with 4408 and the client reconnects to a `full`. A write
  that cannot finish in 10 s closes. `tcp_notsent_lowat` 16 KiB. The shard never waits.
- Heartbeat: client `p` every 10 s. The socket stores `last_seen_s: AtomicU32` in a sharded
  registry; one sweeper per registry shard every 5 s closes sockets silent for > 30 s. No
  per-socket timer.
- Cloudflare proxying a WebSocket still costs one TLS connection to the origin per socket; keep it
  as an emergency toggle only.
- fastwebsockets is a later swap behind a socket trait if measurement says per-socket RSS or frame
  CPU matters (spike `ws-mem` decides).

## 4. In-memory game (D-05)

`Game`: `shakmaty::Chess`, `moves: Vec<u16>` (from 6 bits, to 6, promotion 3), `clk_after:
Vec<u32>` (centiseconds), `hashes: Vec<u64>` (Zobrist, cut at each irreversible move), `Clock` plus two
`LagTracker`s, two players (`u64` id, `Arc<str>` name, `i16` rating, `Option<ConnRef{idx,gen}>`,
`gone_since`), meta (id, time control, `v: u32` event sequence, offers bitset, status). Spectators
and chat are `Option<Box<..>>`, allocated on first use.

- `v` counts events. On any gap the client sends `resync` and the server always answers `full`
  (1-2 KB, rare). No per-game ring buffer. After recovery `v` differs from the pre-restart value
  (offers are not journaled): the server answers every reconnect with `full` and clients adopt the
  server's `v`.
- A finished game stays in the slab 60 s (late `full`, spectators), then the slot is freed;
  `gen` stops stale handles reaching a reused slot. A handle carries its game id, so a command
  for an evicted game is answered `err gone` with `g`. A `sub` for a game the shard does not
  hold emits `Notice::SubMiss`; the archive answer task (below, D-51) replies from the store.
- Spectators are a lazy list per game (cap `max_spectators`, default 200). Fan-out is per
  recipient on the shard loop: the event is encoded once, every recipient gets a clone of the
  same `Bytes` through a recipient span, and a full socket queue closes that socket with a
  `full` on reconnect. Open item: a very large audience (S3, 10k watchers) may need a relay
  task per game if S3 shows shard-loop p99 growth; not built yet.

## 5. Timers and clocks

- Per shard `BinaryHeap<Reverse<(deadline_cs, slab_key, gen)>>`, lazy invalidation, compacted
  when longer than 2x live games, one `sleep_until(min)`. Kinds: flag, first move (abort), abandon
  claim, recovery pause, eviction. A timer wheel only if profiling shows the heap.
- Clock: `remaining: [i32; 2]` cs, `inc`, `running: Option<Color>`, `since_cs: u64` from an
  injected monotonic `Clock` trait. Elapsed time is measured from the socket's `recv_at`. Clock starts
  after black's first move.
- Lag (verified against scalachess `LagTracker.scala` / `Clock.scala` by slice 1): `quotaGain =
  min(100, est_secs * 2 / 5 + 15)` cs (integer division; 15 at 0 s, 39 at 60 s, 87 at 180 s, 100 from
  213 s); quota starts at 3x gain and is capped at 7x gain; on a timed move `comp = min(lag, quota)`
  then `quota = min(quota + gain - comp, 7 * gain)`. We additionally cap the claimed lag at
  `min(client claim, server RTT, 100 cs)` (not in scalachess). Flag grace is `max(lag
  estimate, min(quota, 50))` cs, the estimate being a decaying one clamped to the quota (scalachess
  uses `min(quota, 200)`, more lenient). Differences are
  listed in the `clock.rs` module comment.
- Flag fairness: the shard arms the flag timer at `deadline + FLAG_DRAIN_SLACK_CS` (default 5 cs,
  to be set from the measured p99 delay between socket stamp and shard enqueue), then first drains
  pending commands; a move with `recv_at <= deadline` is processed before the timer, and `on_move`
  still flags it when its compensated move time is not below the remaining time (as scalachess
  `Clock.step`). Flag deadline = `since + remaining + grace`. Flag against
  insufficient mating material is a draw.

## 6. SQLite persistence (D-03, D-04)

- Writer: one dedicated connection (sqlx on stock bundled SQLite), `BEGIN IMMEDIATE`, W = 1
  (D-18). No `BEGIN CONCURRENT` and no custom SQLite build in production: append-only inserts hit
  the rightmost page, concurrent writers would conflict every time, and spike `wal-layout` found
  no win in it. SQLITE_BUSY is retried a bounded number of times, each after a rollback; FULL and
  IOERR are not retried inside the writer (see Errors below).
- Journal: `journal_0` / `journal_1` (`seq INTEGER PRIMARY KEY, game_id, kind, ply, payload
  BLOB`), no secondary index. Kinds: `Create` (header), `Move` (mv, clk_after_cs, recv_ms),
  `Snapshot`, `End`. Rotation every 20 s (D-17b): shards write a `Snapshot` of each live game into the
  new table spread across the epoch; when every shard confirms, `DELETE FROM journal_old` (no
  WHERE, truncate optimisation). The contract: the driver starts a pass (`Input::Snapshot
  { begin: true }`) only after the writer switched to the new table (`begin_rotation`), steps it
  until the shard reports `wrapped` with a `seq_mark`, and confirms only when the writer's
  committed mark for that shard has reached `seq_mark` (`Shared::rotation_confirmed`), then
  calls `finish_rotation`, which empties the old table and clears the `rotating` flag in one
  transaction; a snapshot that cannot be captured fails the pass (`failed`), which is never
  confirmed and is retried with another `begin_rotation`, which does not flip the tables again
  while `rotating` is set (the old table still holds the only older records).
- Recovery: read the inactive then the active table in `seq` order (a crash between
  `begin_rotation` and `finish_rotation` leaves both populated); a Snapshot replaces game state,
  later Moves apply with dedupe by ply (a gap ends the tail). A Snapshot is accepted only if its
  ply is >= the ply already reconstructed for that game, so a replayed or reordered snapshot never
  rolls a game back (counted as `stale_snapshots`). Every candidate game is checked against the
  `game` table: one with an archive row is never live, even if its `End` row does not decode. A
  game with an `End` and no archive row is returned as `needs_archive` and repaired by the
  writer. Rows that do not decode are skipped and counted. The result also carries the largest game id (`meta`,
  `game` and the journal) for `GameIdGen::resume`.
- Recovery re-journals, and never drops (slice 6 fix, D-25): a recovered live game's only
  durable copy is in the tables the process just read, and the first rotation deletes the older
  one. So every `Input::Recover` of a running game appends a `Snapshot` of it to the writer's
  current table at once, and a game that cannot be recovered (corrupt journal, shard full) is
  ended as `aborted`, unrated, with an `End` record and an `Ended` archive entry instead of
  vanishing (a duplicate or a draining shard leaves the journal alone). The driver announces a
  shard's recoveries (`Input::ExpectRecoveries { count }`) before sending them and starts no
  rotation pass while `Shared::recoveries_pending()` is above zero; the core defers a pass
  (`SnapshotProgress::deferred`) until every outcome is known, so no pass can wrap, be confirmed
  and drop the old table under a recovery still in a queue. `Shutdown` is never deferred.
- Shard swap buffers: `Mutex<Vec<JournalRec>>`, appended once per loop iteration; the writer
  `mem::take`s all buffers every 10 ms or at 2048 records, multi-row inserts of 256/64/16/1 rows
  with cached statements. After commit it publishes the committed mark; the shard sends `start`
  only after the game's `Create` record is committed and `end` (and a `full` of a finished game)
  only after its `End` record is committed, so a crash cannot resurrect a game whose start or
  result a player has seen. The writer commits **one transaction per taken batch**, covering the
  journal records and the batch's `Ended` records.
- Game end, one transaction: insert `game` (packed u16 moves blob, varint cs clocks, rating
  before and deltas, ~400 B), insert two `user_game(user_id, ended_ms, game_id)` rows, read and
  update the two `rating(user_id, perf, mu, phi, sigma, nb, last_ms) WITHOUT ROWID` rows with
  Glicko-2. The shard has already emitted the `End` journal record in the same batch, so the
  writer appends none.
- Game ids: `(secs_since_2026 << 17) | feistel17(counter)`, 47 bits, base62 8 chars; ordered by
  creation time, NOT by end, so a long game created first ends after shorter ones. The portal feed
  therefore pages by `game.feed_seq`, a counter assigned inside the archive transaction (single
  writer: commit order = seq order, a rollback returns the number): `GET /games?after_seq=<n>`
  = `Reader::feed(after_seq, limit)`, and `GameSummary.feed_seq` is the next cursor. Every game
  appears exactly once, in commit order, whatever its id.
- Quarantine: before `BEGIN` the writer validates every record and ended game (codec encoding,
  archive size, ids and users within SQLite's i64). An item that can never be stored is set aside
  and returned in `CommitInfo.quarantined` (`game_id`, reason, record or ended game); the rest of
  the batch commits. A quarantined ended game is never archived, rated or listed. Its `End`
  journal record stays until the next rotation deletes it, so a restart before that may report
  it; afterwards nothing does: the log line, `arena_store_quarantined_*` and `CommitInfo` at the
  time are the only report (D-31). Codec and range errors are never retried and never come back
  as `Err`. A quarantined journal record (not an ended game) while a rotation pass runs fails
  that pass (6.1).
- Errors: `StoreError::class()` is `Retriable` (BUSY after the bounded retries, FULL, IOERR, a dead
  connection), `Fatal` (corruption, read-only or missing file, newer schema, `Locked`) or `Poison`
  (codec or range). The driver owns the policy (disk-full alarm, back-off, when to give up);
  `Writer::reopen()` rebuilds the connection and reloads the rotation state, for use after
  repeated retriable failures.
- Backup: `Store::backup_to(path)` (or `Reader::backup_to` with a `TruncatePause`) runs
  `VACUUM INTO` on a dedicated read-only connection (it fails on the `query_only` pool). Writes
  continue; the copy holds everything committed before the call and is created with mode 0600.
  A `TruncatePause` guard (`Checkpointer::pause_truncate`) holds TRUNCATE checkpoints back while
  it lives so the WAL is not reset under the copy (PASSIVE continues).
- Single instance and files: `Store::open` takes an exclusive non-blocking advisory lock on
  `<db>.lock` (held by the `Writer`; `StoreError::Locked` if taken, released on `kill -9`). The
  database directory (0700), database, `-wal`, `-shm`, lock and backup files (0600) are created
  private regardless of umask; the systemd unit must also set `UMask=0077`.
- Known gap: journaled records carry no rating hints and no player names. A game archived by
  recovery repair (`needs_archive`) seeds a user without a rating row at 1500, not at the hint
  the shard knew; a game that ended normally is not affected. The codec is unchanged.
- Pragmas: `journal_mode=WAL`, `synchronous=NORMAL`, `page_size=4096`, `temp_store=MEMORY`,
  `journal_size_limit=64MiB`. Writer: `wal_autocheckpoint=0`, `cache_size=-131072`,
  `busy_timeout=250` (below the shed threshold). Checkpoint connection: PASSIVE every 1 s,
  TRUNCATE when WAL > 64 MB (D-19), `busy_timeout=20`: a TRUNCATE holds the WAL write lock while
  it waits for readers, so the writer stalls at most that long; on timeout it is counted busy and
  retried on the next 100 ms tick. Read pool: 4 connections, `query_only=1`, `mmap_size=512MiB`,
  `busy_timeout=2000`.
- Loss: a process crash loses uncommitted records (<= 25 ms p99); an OS crash up to ~1 s.
- Restart rule: each clock returns to its value after the last journaled move; the game stays
  paused until the side to move reconnects or 30 s pass; abandon timers reset.
- Shedding by `journal_age` (age of the oldest uncommitted record): > 250 ms new seeks and
  challenges get `err busy`; > 2 s new sockets of users without a live game get 4503 (users with
  one stay admitted). `/readyz` is **not** driven by shedding (D-32): it is 503 while starting or
  draining, and when the store has failed continuously for 30 s. An acked move is never dropped
  by shedding; the crash window is <= 25 ms p99 while the store is healthy (see 6.1 for an
  outage). Alarm if buffers exceed 256 MB. The first-move timer starts at game creation, before
  `start` is released, so writer lag eats into it; shedding bounds that.

### 6.1 Driver, start-up, shutdown, supervision (slice 7a, as built)

Code: `driver.rs` (loop, error policy, shedder), `rotate.rs` (rotation passes), `startup.rs`
(`recover_and_start`, `Running::shutdown`), `supervisor.rs`, `backup.rs`, `store_metrics.rs`,
`expose.rs`. Runbook: `docs/RUNBOOK.md`.

- **One task owns the `Writer`** (through the `JournalStore` trait, so tests use a double).
  Every `journal.tick_ms` (10 ms) or when a shard buffer holds 2048 records
  (`JournalBuf::set_flush_wake`) it takes every shard's buffer in shard order, at most
  `journal.max_batch_records` (50,000) records in all (`JournalBuf::take_up_to`; the `Ended`
  entries go with the take that drains a buffer, and while records remain the driver loops at
  once), maps `Ended` to `EndedGame`, calls `write_batch` (one transaction) and then `commit(mark)`
  per shard in order. Marks are counts, so a partial take is safe and a backlog after an outage
  is written in bounded slices. The writer's calls are never inside `select!` or a timeout. A failed batch stays in
  the driver and is retried before anything newer is taken; it is never dropped.
- **Errors by `StoreError::class()`.** *Retriable*: exponential back-off (20 ms doubling to 1 s),
  shedding on at once (new games and new sockets), `Writer::reopen()` after every 5th failure in
  a row, `/readyz` 503 after 30 s of continuous failure, everything cleared by the next commit. Running games continue in
  memory, and a move acked during an outage is durable only after the store is back: a crash in
  that window loses it, and the outage length bounds the loss. *Poison*: `write_batch`
  quarantines such items itself (`CommitInfo.quarantined`: log, `quarantined_total`); an `Err`
  of this class would be written item by item. The shard still releases the game's `end` frame
  (D-31). *Fatal*: the driver task ends with the error, the supervisor fails the process.
- **`journal_age`** = age of the oldest record not yet durable, including the batch being
  written or retried (`JournalBuf::pending_since`, the driver's in-flight stamp). A separate
  task evaluates it every 20 ms, so shedding reacts while the driver is inside a slow write:
  on above 250 ms / 2 s, off below half. Admission flags: `is_shedding_games()` (lobby: `err
  busy`), `is_shedding()` (sockets), `is_unready()` (`/readyz`). The shedder is the **only**
  writer of these flags (and of `arena_store_shedding_*` and `arena_store_down`): the driver
  states what it wants in an atomic request word (writer failing, rotation escalated, store down
  for the grace) and the shedder combines it with the age rule every 20 ms. A `journal_age`
  above `not_ready_after` (30 s) also sets unready (cleared below half), so a write that never
  returns, which the driver cannot report itself, still turns `/readyz` 503. Exported as
  `arena_store_journal_age_ms`.
- **Rotation** (`Rotation`, over arena-store's `Rotator`): a pass starts when the period is
  due and every shard's `recoveries_pending() == 0`. `begin` flips the table (or restarts a
  pending rotation without flipping; its own schedule, no `Rotator`), then `Input::Snapshot { begin: true }` goes to every shard
  with `try_send` (the driver never waits on a shard queue), then steps every 100 ms with a limit
  of live games / (spread / step) (live = created + recovered - ended of that shard, at least 16),
  so a pass spreads over about 5 s. A shard answering `deferred` gets the begin again. The
  rotation is finished (`finish_rotation`, `DELETE FROM journal_old`) only when **every** shard
  reports `rotation_confirmed()` for a pass that began after this attempt's `begin_rotation`
  (its pass number is above the one it had before the begin was sent) and the writer's committed
  mark has reached that shard's `seq_mark`. A failed pass (`failed`) is restarted with `begin`
  after 1 s. `arena_rotation_pending_seconds` is the alarm; above two periods a log error is
  written each period. A rotation failure is **not** a writer failure: a store error of
  `begin_rotation`/`finish_rotation`, a failed pass, and a journal record the writer quarantined
  while a pass runs (it may be a live game's snapshot; confirming the pass would drop the only
  copy, so the pass fails) share one consecutive-failure counter
  (`arena_rotation_consecutive_failures`) with their own back-off (1 s doubling to 10 s). They do
  not touch the shedding flags; after `journal.rotation_escalate_after` (5) in a row new games
  are shed and an error is logged, and a finished rotation resets it. A non-retriable error is
  fatal as before.
- **Start order** (`startup::recover_and_start`): lock and open the store (`Store::open`:
  `Locked` if another instance runs) and `Reader::recover()`; `GameIdGen::resume(key, max id)`;
  start the shards **without a listener** (`Server::start_shards`); per shard
  `ExpectRecoveries { count }` then every `Recover` (the players are named by user id, the rating
  is the stored one, `1500` without a row); wait until every outcome notice arrived and
  `recoveries_pending() == 0`; repair `needs_archive` (`write_batch(&[], ..)`, retried 10 times);
  start the driver (the recovery's snapshots and the aborted games' `Ended` go through the normal
  path) and wait until every shard buffer is committed; only then enable rotation, spawn the
  checkpointer and the backup timer, start the accept loop (`Server::serve`) and clear
  `unready`. The admin listener answers after that: until then a probe gets no answer.
  Recovered players reconnect through the normal ticket or resume path; a game paused by the
  restart rule resumes when the side to move returns or after 30 s.
- **Shutdown** (`Running::shutdown`, SIGTERM): the lobby stops, then `Server::shutdown`
  (draining, `reconnect`, shards freeze their games, snapshot and stop) while the driver keeps
  writing the snapshots and a backup in progress is cancelled concurrently (never awaited); the
  archive answer task stops once the sockets are closed; then the driver's final flush (retried up to
  `journal.final_flush_timeout_ms`, checked between attempts: a call that never returns is
  ended by systemd's stop timeout), then a TRUNCATE checkpoint over a fresh connection, then
  exit 0. The flush reports as lost every record or ended game it could not write and every
  record still in a shard buffer; any loss is a non-zero exit. SIGHUP re-reads the key files as
  before.
- **Supervision**: the shard runners, sweepers, accept loop, driver, shedder and backup timer
  hold a `CoreGuard`; one that ends outside an orderly shutdown (or unwinds) reaches
  `Running::core_failure()`. The binary logs it, marks the server unready, makes one best-effort
  flush (`emergency_stop`, 5 s, a timeout on purpose: the process exits right after, D-34) and
  exits non-zero: systemd restarts it and recovery runs. The checkpointer lives in `arena-store`
  and cannot hold a guard: a watchdog judges its counters every 10 s or more. Only completed
  PASSIVE and TRUNCATE checkpoints are progress; a period with nothing counted, or
  `store.checkpoint_failed_periods` (6) in a row with failures and none completed, fails the
  process; busy-only periods raise `arena_checkpoint_stalled_periods` (a long reader).
- **Backups**: `backup.dir` set: every `backup.interval_s` (at least 300) the server prunes the
  directory to `keep - 1`, refuses the copy (counted in `arena_backup_failures_total`) unless the
  filesystem has more than 2 x (database + WAL) + `backup.min_free_bytes` free (`statvfs`, the
  `rustix` crate: std has none and the crate forbids `unsafe`), then writes
  `arena-YYYYMMDD-HHMMSS.db` with `VACUUM INTO` while TRUNCATE is paused, under a `.partial`
  name, fsyncs it, renames it and fsyncs the directory. A second process cannot do it: the
  server holds the database lock (D-33). `arena_disk_free_bytes` is sampled every 10 s.
- **Readiness**: the unit is `Type=notify`; `notify::ready()` (`READY=1` on `$NOTIFY_SOCKET`,
  std `UnixDatagram`) runs after recovery and the listeners, `STOPPING=1` at SIGTERM.
- **Metrics**: `GET /metrics` on the admin listener (Prometheus text, `expose.rs`): the socket
  layer, the shards summed, admission state, and `arena_store_*`, `arena_rotation_*`,
  `arena_wal_*`, `arena_checkpoints_total`, `arena_backup*`.

## 7. Lobby and pairing (D-08)

One lobby task is the only creator of games, which makes "one live game per user" race-free.
Quick pairing: pools per `(time control, rated)`, a wave every 2 s or at 20 waiting, sort by
rating, greedy pairing within +-50 widening to +-500 over 30 s, avoid the last opponent. Friend
links: 128-bit token in memory, 30 min TTL (lost on restart, documented). Arena tournaments come
after capacity is measured. As built (slice 7b; frames and rules in `docs/PROTOCOL.md` section 7,
REST in section 6):

- `lobby/state.rs` is the pure state machine (no I/O, time passed in), `lobby/mod.rs` the task,
  the `LiveSet` (users in a live game), the channel and the stats, `lobby/tc.rs` the time
  controls and perfs. Sockets `try_send` a `LobbyMsg` (a full queue is `err busy`); the task
  reads ratings (cache, then `Reader::rating`, then the ticket hint), steps the state machine,
  writes frames through `Registry::try_send` and sends `Input::CreateGame` to the shard with
  `try_send` (a shard that cannot take it frees the players and they are told `busy`).
- **`LiveSet`** gets a game when the lobby sends it (`try_begin`, atomic for both players) and when
  start-up recovers it (`begin_recovered`, before the listener opens). A finished game leaves it
  on `Notice::EndDurable`, when its `End` record is committed (D-59), never when the result is
  decided: so no new game of either player can be journaled before that `End`. The runner passes
  gated notices on before the gated frames of the same commit, so a player who reads `end` is
  already free. `CreateRefused` (nothing was journaled), `RecoverRefused` and `RecoverFailed`
  (start-up, before the lobby runs; the aborted game's `End` is durable before the listener
  opens) remove it at once. A quarantined `End` (D-31) still frees: the batch commits without it
  and the mark moves. `LiveSet::end` acts once per game, so a repeated notice never frees a
  later game of the same players. It implements `LiveGames`, so shedding admits sockets of
  players, and `hello.g` names a player's live game.
- **Rematch (D-50)** lives in the lobby (`lobby/state/rematch.rs`), not the shard. When the shard
  journals a game's `End` it also emits `GatedNotice { mark, Notice::EndDurable }`; the runner
  holds it in a queue beside the gated frames and passes it on only when the writer's committed
  mark reaches `mark`, `notice_handler` frees the players and forwards it as
  `LobbyMsg::GameEnded` with `try_send` (a full queue loses the slot and counts
  `arena_lobby_rematch_lost_total`; the players are free all the same). A rematch's
  `Create` is therefore journaled only after the old game's `End` is committed, and a `kill -9`
  cannot recover two live games for one pair. The rematch itself is `make_game` with swapped colours, so
  `LiveSet::try_begin` makes a double accept atomic.
- **Live listing.** Each shard runner republishes `Arc<[LiveRow]>` (sorted by id) into
  `Shared::live` at most once a second and only after a journal record or a committed-mark move;
  `GET /api/v1/live/games` clones the shard pointers and merges them, no store read. A game is
  listed once its `Create` mark is committed (`create_mark`), so a crash never forgets a listed
  game.
- **Rated pools (D-60, D-61).** The socket hands the lobby an `Origin` with every request: the
  salted key of its address (`Admitted::pairing_key`: the exact IPv4 address, the IPv6 /64, as
  the per-address cap counts them) and the salted key of the ticket's `dh`
  (`Admission::device_key`), 0 when unknown; `Debug` prints neither. A rated wave passes them to
  `arena_core::pairing::pair_counting` as `ip_hash` (0 while `LobbyStats::same_network_rated`,
  set from `lobby.same_network_rated` at start and on SIGHUP, is off) and `device_hash`, counts
  the candidates they refused (`arena_lobby_pairs_skipped_total{rule}`), drops colour wishes and
  colour history, and tosses the lobby's coin for each pair (an OS-seeded `StdRng`,
  `Lobby::seed_coin` in tests). Casual pools are unchanged. Seeks, challenges and the rating
  cache are memory only.
- **REST** (`rest.rs`) is merged into the admin router by `admin::app`.

## 8. Tickets and abuse (D-07, D-09)

- Ticket: PASETO v4.public (Ed25519), `kid` in the footer, keyring in config. Claims `sub`,
  `name <= 20`, `rh` (rating hint), `iat`, `exp <= 60 s`, `jti` (128 bit), `aud = arena-ws`.
- Replay: `jti` set until expiry (cap 1M, refuse beyond); reject `iat < boot - 5 s`.
- Delivery: ticket in the first WS frame within 3 s, never in the URL. On success the server
  issues an HMAC resume token (15 min) so reconnect storms do not hit the portal.
- The rating hint seeds a brand-new user only and is ignored afterwards (owner to confirm).
- Limits: per socket token bucket 20 msg/s burst 40, chat 1/s burst 3; per user seeks and
  challenges 10/min, at most 4 sockets; per IP new connections throttled before TLS by /24 (/64)
  at 20/s (soft), up to 200 sockets (CGNAT). Escalating cooldown for aborts and abandons.
- Admission: global socket cap (default 12,000, D-20; the binary refuses to start when the
  open-file limit is below twice that plus 512); TLS handshake semaphore 1024 (and at most 64 in
  flight from one /24 or /64, so a slowloris from one network cannot take them all) with 5 s
  timeout then 4503 + Retry-After; on restart `reconnect.after_ms` spread over 0-15 s scaled by
  socket count. For 90 s after boot the per-network connection rate and burst are multiplied by
  5 (after a crash or deploy every client comes back at once, often from shared addresses). The
  TLS ticket key is not persisted.
- Shedding: while `journal_age` is high, new sockets get 4503 **except those of users who hold a
  live game** (`conn::LiveGames`, implemented by the lobby): the decision comes after the auth
  frame, so a resume reconnect to a game in progress still gets in. Draining refuses everyone.
- Deny list: `ConnCtx::revoke_user(user, until_ms)` bans a user (checked in memory, bounded by
  `auth.revocation_cap`, pruned by time): tickets and resume tokens are refused with 4403 and
  every live socket of the user is closed with 4403; `clear_revocation` lifts it. The admin API
  persists both in the `ban` table (migration 0003) through the journal driver's writer and
  answers after the commit; the start loads the live bans before the listener opens (D-63).
- Per socket: at most 16 subscriptions (a 17th `sub` is `err capacity`), counted in the socket
  task; `unsub` goes by game id when the handle cache forgot the game, so a seat can always be
  given up.
- Deployment: the WebSocket listener must be reachable **directly**: a DNS-only A/AAAA record to
  the VPS on :443, the firewall open to 443 and ssh only. Behind a proxy or `cloudflared` every
  client shares the proxy's address and the per-address caps, the per-network rate limits and
  the address rule for rated pairing all misfire (one address can be the whole player base).
  PROXY protocol v2 is **not implemented**; supporting it needs the owner's agreement (it would
  also need a trusted-proxy list so a client cannot forge its address).

### 8.1 As built (slice 6: `conn`, `serve`, `admission`, `registry`, `auth`, `config`)

- **Path of a connection.** accept, then `Admission::admit` on salted hashes of the address
  (global cap, per-/24 or /64 rate bucket, per-address count, handshake permit; a refusal drops
  the TCP connection at once, no TLS work), `TCP_NODELAY`, TLS and HTTP/1.1 upgrade under one 5 s
  budget, then one task per socket (`conn::run`). The handshake permit is released at the upgrade.
  No raw address is stored, logged or used as a label.
- **Policies decided.** Per-user cap: the 5th socket closes the **oldest socket that holds no
  game** with 4409 (a refused newcomer would lock a user out behind a half-open old socket; the
  client must not auto-reconnect after 4409). Skew: 5 s each way (`iat <= now + 5 s`,
  `now <= exp + 5 s`; `jti` kept until `exp + 5 s`). Names: Unicode letters and digits plus
  `space _ - .`, 1 to 20 characters, NFC (`auth::sanitise_name`). Rating hint: clamped 400..4000,
  default 1500. Resume token: also carries the hint, refreshed on heartbeats, chain capped at 4 h.
  A handshake-semaphore overflow drops the connection instead of queueing it; 4503 with
  `retry-after=<s>` is sent after the upgrade (draining; shedding, which a later slice drives
  from `journal_age` through `Admission::set_shedding`, and which admits users who hold a live
  game). A replay set that is full is also 4503 (the ticket is fine, the server is busy); a
  user on the deny list is 4403.
- **Drain.** `Server::shutdown`: stop accepting, `readyz` false, per-socket jittered `reconnect`
  (150 ms per 1000 sockets, 0.5 to 15 s), `Input::Drain` to the shards, 2 s grace, close the rest
  with 1012, wait for every `ConnGone`, `Input::Shutdown` to the shards; the caller then flushes
  the journal buffers it gets back. **Games are frozen from `Input::Drain` on (D-51):** the step
  first settles what is due (`settle_flags`: queued flag claims are answered and every running
  clock already out of time at the step's `now` ends `outoftime`, as the flag timer would, so a
  player whose time was up cannot get it back from the restart); then the shard answers every
  game command (`move`, `resign`, `abort`, `draw-*`, `claim-*`, `flag`) with `err busy`
  carrying `g` and fires no flag, first-move or abandon deadline (a paused recovered clock stays
  paused). No new result is created during the drain: an `end` frame is gated on its journal
  commit, which the 2 s grace does not wait for, so a result decided then could be lost to
  the client. A result decided just before the freeze (a command stepped before `Input::Drain`,
  or a settled flag) reaches its players by the gated `end` if the commit lands before the
  sockets close, otherwise by the archive answer after the restart. Nothing else is lost:
  recovery restores every clock to the last journaled move, so the drain is never charged to a
  player. Subscribing, leaving and `resync` still work.
- **Archive answer (D-51, `archive_answer.rs`).** A `sub` for a game no shard holds (evicted 60 s
  after its end, or ended across a restart) makes the shard emit `Notice::SubMiss { conn,
  game_id }` and send nothing (`ShardConfig::sub_miss_notice`, set with the store; the in-memory
  journal answers `err gone` at once). The notice handler queues it (`archive_answer.queue`, 4096;
  full: `err busy` with `g`, and the same for a second lookup of a socket that has one in
  flight). One task takes `archive_answer.permits` (2) of the `store.readers` (6) reader
  connections, reads `Reader::game_result` (status, outcome, plies, each side's last clock; no
  moves, no rating) and sends `end` with `"arch":true` and `v = plies + 1` (clients ignore that
  `v`), or `err gone` with `g` when the game is not archived; a failed or slow (2 s) lookup is
  `err busy`. Every answer frees the socket's subscription slot for that game
  (`ConnShared::release_sub`), so stale lookups never use up its 16. The permits are a
  semaphore, not reserved connections: REST's default `api.read_concurrency` is
  `store.readers` minus the permits (at least 1; with an API key the config requires
  `permits < store.readers`), so stale `sub`s alone cannot take every connection, but an
  explicit `api.read_concurrency`, the lobby's rating reads (250 ms timeout) and a backup share
  the same pool. Any authenticated user may ask: the feed lists every archived game, friend
  games included, and the archive answer reveals no more (status, result, plies, clocks); the
  only limit is one lookup in flight per socket. The shard stays pure and never waits for it; the hot path reads nothing
  from the store. Metrics `arena_archive_answer_*` (requests, hits, not found, busy, errors,
  queue depth, in flight, lookup time histogram).
- **Contract for slice 7b (lobby, REST).** `startup::Running` is what the binary holds: `server`
  (`shard_for`, `ctx`), `id_gen: Arc<Mutex<GameIdGen>>` (resumed past every stored id; the lobby
  is its only caller), `reader: Option<Arc<Reader>>` (REST reads; `None` only with the
  in-memory journal), `store_metrics`. The lobby sends `Input::CreateGame` to
  `Server::shard_for(game_id)` with `PlayerInit::conn = Registry::newest_conn(user)` and reads
  `Created`/`Recovered`/refusals from the `NoticeHandler` in `StartParams::notices`; it also
  receives a `Recovered` for every game rebuilt at start (before the listener opens), which is how
  it learns the live games, and it implements `conn::LiveGames` (`StartParams::live`). It refuses
  new seeks and challenges with `err busy` while `Admission::is_shedding_games()`. The admin
  route calls `ConnCtx::revoke_user` / `clear_revocation`; add routes with
  `admin::router(..).merge(..)`. Not wired yet: `Input::ConnBack` (a soft away state), REST,
  the lobby. The in-memory journal exists only behind `--dev-memory-journal` (or
  `dev.memory_journal = true`): `startup::JournalMode::select` picks the store otherwise, and the
  double is never a fallback.

### 8.2 Config surface (TOML file, `arena --config PATH`, env `ARENA_CONFIG`)

Every key can be overridden as `ARENA__<SECTION>__<KEY>=value` (`ARENA__LIMITS__MAX_SOCKETS=50000`).
The file holds paths, never secrets. SIGHUP re-reads the certificate, key, keyring and resume key
files, validates all of them first and swaps them together (a failure of any one keeps all the
running ones), then applies `lobby.same_network_rated` and the seasons' `exclude` and `void`
(D-62); other keys need a restart. `arena --check`
validates the file and the key files and exits. Durations are in milliseconds (`_ms`).

| key | default | meaning |
|---|---|---|
| `listen.ws_addr`, `listen.admin_addr` | `0.0.0.0:8443`, `127.0.0.1:9090` | WebSocket (TLS) and admin (health) listeners |
| `listen.backlog` | 8192 | `listen(2)` backlog of the WebSocket listener (kernel cap: `somaxconn`) |
| `tls.cert_file`, `tls.key_file` | required | PEM chain and key |
| `tls.session_tickets` | `true` | stateless TLS 1.3 tickets, key in memory only (not yet measured) |
| `auth.keys` | required | `[[auth.keys]] kid, public_key` (Ed25519, 64 hex); several during a rotation |
| `auth.resume_key_file`, `auth.resume_key_previous_file` | required, none | hex key, at least 64 digits (`openssl rand -hex 32`); the previous one only verifies |
| `auth.clock_skew_ms`, `auth.replay_cap` | 5000, 1000000 | skew tolerance (max 30000), replay set size |
| `auth.resume_ttl_ms`, `resume_max_session_ms`, `resume_refresh_ms` | 900000, 14400000, 600000 | resume token life, chain cap, refresh age |
| `auth.allowed_origins` | `[]` | exact `Origin` values accepted when present |
| `auth.revocation_cap` | 10000 | users on the deny list at once |
| `limits.max_sockets` | 12000 | open connections (D-20 first goal; set from `docs/CAPACITY.md` once measured); the open-file limit must be at least twice this plus 512 |
| `limits.per_user_sockets`, `per_ip_sockets` | 4, 200 | per user, per address (IPv6 /64) |
| `limits.new_conn_per_s`, `new_conn_burst` | 20, 40 | per IPv4 /24 or IPv6 /64, before TLS |
| `limits.handshake_concurrency`, `handshake_timeout_ms` | 1024, 5000 | TLS plus upgrade in flight and their budget |
| `limits.handshakes_per_net` | 64 | handshakes in flight from one /24 or /64 |
| `limits.storm_window_ms`, `storm_multiplier` | 90000, 5 | after boot, the per-network rate and burst are multiplied for this long (`0` turns it off) |
| `limits.first_frame_timeout_ms` | 3000 | the auth frame |
| `limits.heartbeat_ms`, `idle_timeout_ms`, `sweep_interval_ms` | 10000, 30000, 5000 | heartbeat advertised, silence limit, sweep period |
| `limits.write_timeout_ms`, `write_buffer_cap`, `outbound_queue` | 10000, 131072, 128 | write limit, WebSocket write cap (at least 128 KiB), queue depth |
| `limits.outbound_queue_bytes` | 262144 | bytes queued per socket before 4408 (at least 128 KiB) |
| `limits.msg_per_s`, `msg_burst`, `chat_per_s`, `chat_burst` | 20, 40, 1, 3 | per-socket buckets (chat is for the later chat handler) |
| `limits.registry_shards`, `retry_after_s`, `shutdown_grace_ms` | 64, 30, 2000 | registry shards, 4503 retry hint, drain grace |
| `shards.count`, `queue`, `max_games`, `max_spectators` | 32, 8192, 100000, 200 | game shards and their caps |
| `lobby.queue`, `wave_ms`, `wave_at` | 4096, 2000, 20 | requests queued for the lobby (full: `err busy`), pairing wave period, a pool this large pairs at once |
| `lobby.seek_ttl_ms`, `seeks_per_user`, `max_seeks` | 120000, 4, 50000 | a seek leaves its pools after this long; per-user and total seek caps |
| `lobby.challenge_ttl_ms`, `challenges_per_user`, `max_challenges` | 1800000, 3, 10000 | friend link life and caps |
| `lobby.rate_per_min`, `rating_timeout_ms` | 10, 250 | per-user seeks, challenges, accepts, rematch offers and accepts a minute; longest wait for a rating row |
| `lobby.rematch_window_ms`, `rematch_ttl_ms`, `max_rematches` | 120000, 60000, 20000 | how long after a game's `End` is durable it can be rematched; life of one offer (the window must be at least the offer life); slots of all users together |
| `api.key_file` | unset | bearer key of the REST API (at least 32 characters); unset: no `/api/v1` |
| `archive_answer.queue`, `permits` | 4096, 2 | `sub` lookups of archived games that may wait (full: `err busy`); lookups the task runs at once over the `store.readers` pool (1 to `store.readers`, below it when `api.key_file` is set) |
| `api.read_concurrency`, `rate_per_s`, `rate_burst` | 0 (= `store.readers` minus `archive_answer.permits`, at least 1), 50, 100 | reads in flight, authenticated requests a second |
| `spectate.max_guest_sockets`, `guest_per_ip`, `guest_subs`, `max_guests_per_game` | 3000, 128, 4, 2000 | guest sockets on `/watch` (D-52): in total, per address, subscriptions each, per game (apart from `shards.max_spectators`) |
| `spectate.guest_msg_per_s`, `guest_msg_burst`, `frame_ancestors` | 5, 10, `'self'` | a guest's message budget; the viewer's CSP `frame-ancestors` (where the portal may embed it) |
| `pub.enabled`, `rate_per_s`, `rate_burst`, `global_rate_per_s` | true, 100, 300, 1000 | `/pub/v1` (D-54): per /24 or IPv6 /48, and overall |
| `pub.max_http_conns`, `read_concurrency`, `game_cache`, `live_limit` | 2000, 1, 2048, 100 | open browser connections; store reads of cache misses; cached games; rows of `/pub/v1/live` |
| `pub.lb_min_games`, `lb_max_rd`, `lb_active_days`, `lb_refresh_s` | 20, 110, 30, 60 | leaderboard filters and refresh |
| `[[season]]` `id`, `name`, `perf`, `start_ms`, `end_ms`, `min_games`, `min_opponents`, `max_rd`, `active_days`, `pair_day_cap`, `min_plies`, `day_offset_ms` | -, -, -, -, -, 30, 10, 110, 14, 2, 10, 25200000 | a season ladder (D-56, PROTOCOL section 8); at most 16; frozen once started |
| `[[season]]` `sessions`, `time_control` | `[]`, absent | contest rules (D-62): weekly windows of local time `day HH:MM-HH:MM` (at most 64, no overlap; empty: any time) and the exact clock `"M+S"` of the season's perf (absent: any clock); frozen once started |
| `[[season]]` `exclude`, `[[season.void]]` `from_ms`, `to_ms`, `reason` | `[]`, none | disqualified user ids (at most 10,000) and void windows (at most 256, reason 1..=200 characters); the only season fields SIGHUP applies, by folding the season again (D-62, RUNBOOK section 12) |
| `[[season]]` `amend_final` | false | lets SIGHUP amend `exclude`/`void` once the standings are final (read at every SIGHUP) |
| `log.level` | `info` | JSON logs on stdout |
| `store.path` | required | database file (`<path>.lock`, `-wal`, `-shm` beside it; directory created 0700) |
| `store.readers`, `rotation_period_ms` | 4, 20000 | read pool size, journal rotation period (D-17b; at least 1000) |
| `store.writer_busy_timeout_ms`, `busy_retries`, `busy_backoff_ms` | 250, 5, 10 | the writer's BUSY handling (keep the timeout below `journal.shed_games_age_ms`) |
| `store.checkpoint_sample_ms`, `checkpoint_passive_ms`, `checkpoint_truncate_above_mb`, `checkpoint_truncate_busy_ms` | 100, 1000, 64, 20 | WAL sampling, PASSIVE interval, TRUNCATE beyond this size (D-19), TRUNCATE busy timeout (D-23) |
| `store.checkpoint_failed_periods` | 6 | watchdog periods (10 s or more) with failing checkpoints and none completed before the process exits |
| `store.game_id_key` | `0x5eed1d17` | key of the game id permutation; any value |
| `journal.tick_ms` | 10 | the driver takes the shard buffers at least this often (also at 2048 records) |
| `journal.shed_games_age_ms`, `shed_sockets_age_ms` | 250, 2000 | `journal_age` above which new games / new sockets (users without a live game) are shed |
| `journal.not_ready_after_ms` | 30000 | continuous store failure after which `/readyz` is 503 |
| `journal.reopen_after_failures` | 5 | failed batches in a row before `Writer::reopen()` |
| `journal.backoff_initial_ms`, `backoff_cap_ms` | 20, 1000 | retry delay after a failed batch (doubles up to the cap) |
| `journal.final_flush_timeout_ms` | 10000 | longest the shutdown flush keeps retrying |
| `journal.max_batch_records` | 50000 | most records one transaction writes (a backlog goes out in slices) |
| `journal.rotation_escalate_after` | 5 | rotation failures in a row before new games are shed |
| `journal.rotation_spread_ms`, `rotation_step_ms` | 5000, 100 | a rotation pass spreads its snapshots over about this long, in steps (spread at most half the period) |
| `backup.dir`, `interval_s`, `keep` | unset, 3600, 24 | online backups into `dir` (unset: none), newest `keep` stay; `interval_s` at least 300 |
| `backup.min_free_bytes` | 1073741824 | a copy needs 2 x (database + WAL) + this free on the backup directory's filesystem, else it is skipped and counted as failed |
| `dev.memory_journal` | `false` | run with the in-memory journal double (nothing persisted); also `--dev-memory-journal`; without either the binary uses the store |

### 8.4 Public surfaces (D-52 to D-58)

Guests (`/watch`), the public read API (`/pub/v1`) and the viewer (`/`, `/assets`, `/i18n`) share
the TLS listener with players. They are kept from costing players anything by separate counters
in `Admission`: guest sockets and browser connections that never upgraded each have a cap, and
the config check requires `max_guest_sockets + pub.max_http_conns + handshake_concurrency <=
max_sockets`. A refused upgrade closes its connection so it cannot hold a handshake slot. Guests
never touch the lobby, the per-user socket lists or the archive (a guest `sub` of a game not in
memory is `err gone`); a guest seat is a separate list on the game with its own cap, and the
shard reuses one encoded `full` per game for up to a second. Public answers come from memory:
`public.rs` renders the live list once a second from the shards' snapshots and the
leaderboards once a minute; finished games go through an LRU whose misses take one reader
connection at a time; `season_task.rs` folds each season (`arena_core::season`, pure) from the
archive in `feed_seq` order on its own reader connection and publishes the standings. Reader
pool: `store.readers` 6 = archive answers 2 + public misses 1 + season folds 1 + 2 for the lobby's
rating reads, the admin REST API and backups. Player names reach the archive through the
`player` table (migration 0002) from the games that carried them (D-58).

### 8.3 Open items (known, not fixed)

Found while fixing the Opus review of the socket layer and the shard recovery path (slice 6
rework, 2026-12-02). The review's list of low-severity items was not part of the brief for this
change, so it is not reproduced here; add it to this list. Each item below is a decision, not an
oversight.

1. **A ticket refused for shedding is spent.** The ticket is verified (and its `jti` recorded)
   before the shed decision, because the decision needs the user. The client needs a new ticket
   (a resume token is not spent). Fixing it means a verify step that does not record the `jti`.
2. **The storm window scales the per-network rate and burst only.** The per-address cap (200)
   and the per-network handshake cap (64) stay: a CGNAT address with more than 200 returning
   players is still refused after a restart.
3. **Seats of games that left memory count until the client unsubscribes.** The 16 subscriptions
   of a socket are counted in its task; `Notice::Evicted` does not reach it. (A `sub` for such a
   game is answered from the archive with `end` `arch`, and the client unsubscribes, as the bot
   does.)
4. **The per-socket handle cache holds 32 handles.** Beyond that the oldest is forgotten: a
   command for it is answered `err gone` and the client resubscribes; leaving never needs it.
5. **Revocations made in code are memory only.** `ConnCtx::revoke_user` called directly is not
   stored; only the admin API's route persists a ban (D-63).
6. **`Input::ExpectRecoveries` trusts the driver's count.** Announcing more recoveries than are
   sent holds rotation back for good (the journal grows, nothing is lost); there is no timeout.
7. **A game with an invalid id that cannot be recovered is not archived** (it has no address);
   it is logged and its notice is `RecoverRefused { BadId }`. Cannot happen with ids made by
   `GameIdGen`.
8. **The open-file limit is checked, not raised.** Raising it needs `setrlimit`, which needs
   `unsafe` or a crate; the systemd unit sets `LimitNOFILE`.
9. **`LiveGames` is the lobby's `LiveSet`** (slice 7b). It lists users, not sockets: a player whose
   game ended a moment ago is already free, and a player without any socket still "holds" a game
   until its result.
10. **PROXY protocol v2 is not implemented** (D-29).
11. **Recovered players are named by user id.** Names are not journaled; a recovered game's `full`
    shows the id as the player name until the lobby supplies names (slice 7b can resend them),
    and the rating shown is the stored one (1500 without a row).
12. **The admin listener answers only after recovery**, so `/readyz` has no "starting" answer:
    a probe sees a refused or hanging connection until the server is ready.
13. **The final TRUNCATE uses a new checkpoint connection** because `arena-store` has no one-shot
    truncate and `Writer` has no `close`; wanted there: `Checkpointer::truncate_now` and
    `Writer::close`.
14. **The checkpointer is supervised by counters**, not by its task handle (private in
    `arena-store`); a dead task is noticed after 10 s.
15. **Moves acked during a store outage are memory-only** until the store is back (6.1).
16. **A fatal store error restarts the process**, and the restart finds the same error: the
    unit's start limit (5 in 5 minutes) leaves it failed for the operator.
17. **Rematch slots of revoked users are not dropped** (as seeks are not today): a revoked user
    cannot connect to use theirs, and the slot ends with its window (120 s); the opponent may
    still see the user's offer until then.
18. **The archive answer's clocks are approximate.** The archive stores each side's clock after
    its last move only, so the `end` of an archived game shows those (0 for the side that lost
    `outoftime`), not the clock at the instant of a resignation or an accepted draw.
19. **The drain's freeze is not symmetric in time:** the side to move gets back the time it had
    spent thinking when the drain began (recovery restores the clock of the last journaled
    move) unless it was already out of time (then it loses at the drain), and an abandon window
    or first-move window that was running is not ended. Ending games during the drain produced
    results nobody could be told (D-51). A move stamped before its deadline but still in
    flight when the drain settles the flag loses that race (bounded by the 5 cs flag slack).
20. **A game leaves memory 60 s after its end, not after its `End` is durable.** If the writer
    lags more than 60 s, a `sub` for a game that just ended can get `err gone` before the
    archive has it. Clients retry `gone` once after a few seconds for a game they saw running
    and treat it as final only then (PROTOCOL §4); the timer is unchanged.
21. **Results can be looked up by any authenticated user**, friend games included, one lookup
    in flight per socket and no other limit. Game ids are a keyed permutation
    (`store.game_id_key`), so walking them is a guess, but a user with many sockets can still
    probe ids; the answer reveals what the portal's feed already lists.

## 9. Operations

Metrics (Prometheus, localhost): sockets (open, handshaking, closed by reason), move latency
(`recv_at` to enqueue), shard queue depth and loop time, `journal_age`, batch size, commit time,
WAL bytes, checkpoint time, games live/finished, flags, lag compensation applied, queue-full
closes, ticket rejects by reason, allocator resident/active. systemd: `LimitNOFILE=262144`
(the binary checks the limit at start and refuses a `max_sockets` it cannot serve),
`MemoryMax=10G`, `TimeoutStopSec=45`, `Type=notify`. Kernel: somaxconn and backlog 8192, `tcp_rmem`/`tcp_wmem`
`4096 16384 1048576`, NOTRACK on the WS port, `nr_open`. Graceful stop: stop accepting, readyz
false, send `reconnect`, stop shards, flush writer, checkpoint TRUNCATE (6.1). `deploy/` holds
the unit, sysctl, nftables and example config; `docs/RUNBOOK.md` the procedures. Config: TOML plus env.
Allocator: jemalloc. A panic in a shard is caught per game: that game is aborted and journaled,
the panic counted (no `panic=abort`).

## 10. Verification

- `arena-bot` from at least 2 hosts with several source IPs. S1 idle sockets 10k -> 200k (RSS per
  socket, kernel memory). S2 live games, bullet/blitz mix, log-normal move times (server and wire
  p99, CPU). S3 one game with 10k spectators. S4 `kill -9` with 40k sockets and 15k games (time to
  resubscribe, lost acked moves, clock error). S5 writer A/B at 5k, 20k, 50k moves/s (append-only
  rotation vs random-key table; IMMEDIATE W=1 vs CONCURRENT). S6 5 % of clients stop reading.
- Tests: proptest on Clock and LagTracker (comp <= quota, quota bounds, no negative clock,
  move-vs-flag order); termination positions (3-/5-fold, 50-/75-move, insufficient material);
  Glicko-2 against Glickman's worked example; seeded deterministic simulation of `ShardCore`
  with reordering, disconnects and a crash at any step, then journal replay must satisfy the
  invariants; a real `kill -9` recovery test (every move acked more than 50 ms before the kill
  survives).

## 11. Layout and slices

```
crates/arena-core/    pure: clock, game, glicko2, pairing, ids, codec (no I/O)
crates/arena-store/   migrations, writer, rotation, recovery, archive, read pool
crates/arena-server/  shard, conn, registry, auth, lobby, REST/admin, metrics, config
crates/arena-bot/     load-test bot (S1-S6)
spikes/ws-mem/        rustls + axum WS idle/fan-out memory and CPU
spikes/wal-layout/    S5 matrix for the journal layout
docs/                 ARCHITECTURE, DECISIONS, PROTOCOL, CAPACITY, RUNBOOK
```

| #  | Slice                                                  | Parallel         | Effort | Opus review |
| -- | ------------------------------------------------------ | ---------------- | ------ | ----------- |
| 0a | spike ws-mem                                           | yes              | high   | yes         |
| 0b | spike wal-layout                                       | yes              | high   | yes         |
| 1  | core::clock (Clock, LagTracker)                        | yes              | high   | yes         |
| 2  | core::game (rules, termination, offers, abort, abandon)| yes              | medium | yes         |
| 3  | core::{glicko2, pairing, ids, codec}                   | yes              | medium | glicko only |
| 4  | arena-store                                            | after 0b and 3   | high   | yes         |
| 5  | server::shard + simulation harness                     | after 1 and 2    | high   | yes         |
| 6  | server::{conn, registry, auth}                         | after 0a         | xhigh  | yes         |
| 7  | lobby, REST/admin, metrics, config, shutdown           | after 5          | medium | no          |
| 8  | arena-bot S1-S6                                        | grows with 0a    | medium | no          |
| 9a | season ladder, public watching, leaderboard (D-52..D-58) | after capacity | high   | yes         |
| 9b | arena tournaments (Lichess-style, scheduled)           | after 9a         | high   | yes         |

## 12. Not in v1

Arena tournaments (slice 9b), variants, chess960, berserk, rematch of anything
but a finished 1-vs-1 game, io_uring or thread-per-core, kTLS, persisted TLS ticket key, multiple boxes, binary protocol, spectator delay (D-53: it does
not stop engine help, the organiser's review of the winner's games does),
persisted chat, engine or anti-cheat, IP-bound tickets.

## 13. Top risks

1. Socket memory or handshake CPU worse than estimated (spike 0a).
2. WAL write amplification or checkpoint stalls raise `journal_age` (spike 0b).
3. Bugs in clock, lag or restart refunds (prize integrity).
4. Reconnect storm cascade: TLS, `full` snapshots, the portal issuing tickets.
5. Trust in the portal signing key; single box is a single point of failure.
6. **Resolved (D-59, which supersedes D-39):** `Notice::Ended` freed both players when the result
   was decided, before the `End` record was committed (D-39). The old `End` is appended to its
   shard's buffer before the result is known to the lobby, and the writer's `take_all` takes every shard buffer into one batch
   committed in one transaction, so the new game's `Create` normally commits with or after it.
   It can commit first in two cases: (a) `journal.max_batch_records` stops a pass before the old
   game's shard, and the next pass restarts at shard 0 and takes the new `Create` from a lower
   shard (a sustained backlog can starve the high shards); (b) isolate mode (a poison batch is
   written item by item, in shard order, one transaction each) and `kill -9` in the middle. A
   crash in that gap recovers **both** games as live: `begin_recovered` never refuses, both
   shards rebuild and resume their clocks, and the `LiveSet` maps the user to the last one
   registered, so the player holds two running games. Rematch (D-50) is safe because a slot opens
   only on `EndDurable`, released after `commit(mark)`, which runs after the whole batch, the
   isolate path included. Seeks, pairings and challenges kept the race. Now `Notice::Ended` is
   gone and every finished game frees its players on `EndDurable`, so no new game of theirs can
   be journaled before the old `End`, in any pass order or isolate split. Reproduced and covered
   by `crates/arena-server/tests/one_live_game.rs` (a batch cut, an isolate crash, and a random
   simulation that checks the durable journal after every transaction across restarts); the
   wait is the commit that also releases `end` (about 10 ms from `abort` to `end` in
   `lobby_e2e`, `docs/CAPACITY.md`). Left open by D-31: an `End` record quarantined as
   unstorable still frees the players while a crash would recover its game.
