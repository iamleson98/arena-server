# Architecture

Online chess competition service for one 6-vCPU / 12 GB OVH VPS (1 Gbit/s).
Design goals, in order: correctness of games and clocks, then capacity per
core, then features. Ideas borrowed from lichess: `lila-ws` (a thin socket
tier with versioned game events), `lila` game state in memory with durable
writes after, server-authoritative clocks with lag compensation, Glicko-2,
arena tournaments with a rolling pairing pool, one-socket-per-page clients with
reconnect and resync by event number.

The three owner-mandated features (login, ranking, competition finding) are specified
in `docs/portal/FEATURES.md` and block release.

## 1. Targets (to be proved by `arena-bench`, see `docs/portal/CAPACITY.md`)

| Metric                                          | Target   | Hard ceiling (RAM-bound) |
| ----------------------------------------------- | -------- | ------------------------ |
| Concurrent WebSockets                           | 40 000   | ~90 000                  |
| Concurrent live games                           | 15 000   | ~35 000                  |
| Move round trip, server side, p99               | < 10 ms  | –                        |
| Move round trip over the wire, p99, same region | < 50 ms  | –                        |
| Game-end to rating persisted, p99               | < 250 ms | –                        |
| Memory per idle socket (RSS)                    | ≤ 60 KB  | –                        |
| Moves persisted per second (sustained)          | ≥ 20 000 | –                        |

Advertised capacity = 60 % of the last load-test step where p99 held.

## 2. Topology

```
          Cloudflare (proxied)                    OVH VPS (one binary: arena)
 browser ─ arena.example.com ─ Pages: static Svelte SPA (immutable, brotli)
        └─ api.example.com ───► :443  REST   /api/v1/*   (CF proxy, WAF, Turnstile)
        └─ ws.example.com ────► :443  WSS    /ws          (DNS-only: direct, no CF hop)
                                    │
                    ┌───────────────┴───────────────┐
                    │ axum (rustls, h1+h2)          │
                    │  sockets ─► Hub (64 shards)   │
                    │  Hub ─► Game actors (1 task/game)
                    │  Lobby/Pairing, Tournament actors
                    │  Writer pool ─► SQLite (WAL, BEGIN CONCURRENT)
                    └───────────────────────────────┘
```

- **Static frontend on Cloudflare Pages.** It removes ~300 KB per cold visit
  from the 1 Gbit/s port (the real risk when a tournament starts). The Rust
  server can also serve `web/build` from disk (`ARENA_WEB_DIR`) for dev and
  self-hosting; production leaves it unset.
- **REST behind the Cloudflare proxy** (WAF, rate limiting, Turnstile on
  sign-up). **WebSocket direct** on its own DNS-only host: lowest latency, no
  proxy idle timeout, origin IP is not secret anyway. Cookie scope is the
  registrable domain (`SameSite=Lax`, `Secure`, `HttpOnly`); sockets
  authenticate with a 30 s single-use ticket from `POST /api/v1/ws-ticket`
  because cross-host cookies must not be the only credential.
- TLS terminated in-process with rustls; cert files reloaded on `SIGHUP`
  (acme.sh/certbot). No reverse proxy hop, no second copy of every frame.
- One process. No Redis, no queue, no second service: the lean-infrastructure
  rule from the sibling repos applies.

## 3. Process model (the part that decides capacity)

### 3.1 Sockets

- One WebSocket per browser tab. Topics are subscribed on it: `me`, `lobby`,
  `game:<id>`, `tour:<id>` (see `docs/portal/archive/own-platform/PROTOCOL.md`).
- One task per socket (`select!` on socket read, outbound queue, shutdown).
  Outbound queue is a **bounded** `mpsc` of `Bytes` (cap 64); a full queue
  means a slow consumer and the socket is closed, never buffered without limit.
- WebSocket buffers `read_buffer_size`/`write_buffer_size` ≈ 4 KiB, max frame
  1 KiB inbound (moves are tiny), max message rate: token bucket per socket.
- Heartbeat: client app-level ping every 8-10 s carries its measured RTT; one
  sweeper per Hub shard closes sockets silent for > 30 s. No per-socket timer.
- Frames are serialised **once** per event into `Bytes` and cloned (refcount)
  to every subscriber. No per-recipient serialisation.

### 3.2 Hub

`Hub` = 64 shards by hash of the id. A shard owns `HashMap<GameId, GameHandle>`
behind a `parking_lot::RwLock`; handles are `mpsc::Sender<GameCmd>`. Sockets
look up a handle once at subscribe time and talk to the actor directly.

### 3.3 Game actor

One tokio task per live game, owning all game state; no locks on the hot path.

- State: `shakmaty::Chess`, move list as packed `u16`, position hash history
  (for threefold), clocks, the two players' socket sinks, spectator sinks
  (`SlabVec`), offers (draw, rematch), `last_move_at`.
- Commands: `Move`, `Resign`, `DrawOffer/Accept/Decline`, `Abort`,
  `ClaimFlag`, `Chat`, `Subscribe/Unsubscribe`, `Ping{lag}`, `Shutdown`.
- On `Move`: validate turn, legal move (shakmaty), update clock with lag
  compensation, apply, detect mate/stalemate/insufficient material/3-fold/
  50-move, push `MoveRecorded` to the writer **without awaiting**, broadcast
  one `Bytes` to everyone. The ack to the mover never waits for SQLite.
- One timer per game: `sleep_until(flag_instant)` inside the actor `select!`,
  re-armed on every move. Clients draw the countdown locally from the last
  authoritative `(clock, server_time)`; the server never ticks.
- Lag compensation as lichess: each socket reports a smoothed RTT; the server
  credits `min(lag_estimate, quota)` back to the mover, with a per-game quota
  that regenerates slowly. Bounded so it cannot be abused.
- End of game: the actor sends one `GameEnded` (result, final moves, rating
  inputs) to the writer, notifies subscribers, unregisters, and exits.
- Abandoned game (both sockets gone): clocks keep running; flag fires as normal.
  Opponent-absent claim-victory after 60 s of the opponent being disconnected
  (lichess style), shown as a button.

### 3.4 Lobby and pairing

- Seeks live in memory: `(user, perf, time control, rated, rating range,
colour)`; pools per `(perf, rated)`.
- A pairing task per pool wakes every 1 s (and on new seek if the pool is
  small): sort by wait time, match within a rating window that widens with
  waiting time (±50 → ±500 over 30 s), avoid recent opponents, break ties by
  longest wait. O(n log n) per tick, n small per pool.
- Lobby updates to subscribers are **batched once per second** as a diff,
  never per seek: avoids the O(N²) fan-out.
- Friend challenges: private link `/c/<token>`, same game creation path.

### 3.5 Arena tournaments (v1 "competing" feature)

Lichess-style: fixed duration, join/leave any time, a rolling pool pairs
waiting players with the nearest score, 2 points win / 1 draw / 0 loss,
double points on a win streak, berserk optional (phase 2). One `TourActor` per
running tournament; standings recomputed incrementally, pushed to subscribers
at most every 2 s. Scheduled by admin or by recurring templates.

### 3.7 Season engine

- A `SeasonActor` (one, for the live season) owns the in-memory standings. On `GameEnded`
  (rated, season perf, inside the window) the game-end transaction also updates the two
  `season_player` rows (season Glicko-2 stream, games, wins, per-opponent counters
  capped at 5 for rating purposes); the actor then re-sorts incrementally (a sorted
  `BTreeSet` keyed by score) and publishes the top N and each online user's own rank
  at most every 5 s. Standings are a pure function of the `game` rows: the review
  step recomputes them offline from `game` and must equal the live ones.
- The scheduler (a tokio task, one `sleep_until` to the next transition) moves the
  season `scheduled → live → closing → review → final`, writes the transition to the DB
  first and broadcasts second, so a restart resumes from the persisted state. `ends_at`
  is stored as UTC ms; countdowns use the server `now` offset (PROTOCOL §5 `/seasons`).
- At `ends_at` the season gate flips: new rated games of season perfs are created
  with `season_id = NULL` (they still rate normally); running ones keep their season id
  and finish. When the last season game ended (or 2 h passed) the standings freeze once
  (`frozen_at`) and the podium is computed provisionally.
- Finalising (admin) runs in one transaction: re-run the rule excluding disqualified
  users, write `trophy` rows (unique `(season_id, rank)`), set `final`.
- Eligibility checks and the collusion cap live in `arena-core::season` (pure, tested).

### 3.6 Crash and restart safety

- Every accepted move is journaled (§4) within ≤ 25 ms; the game record is the
  source of truth after a crash.
- On start, the server reloads unfinished games from the journal, rebuilds
  actors, and **adds the measured downtime to both clocks** (never penalise a
  player for our outage); clients reconnect with jittered exponential backoff
  (0.5 s … 8 s) and `resync` by `v`.
- `SIGTERM`: stop accepting, tell sockets `{"t":"reconnect"}` with a jittered
  delay, flush the writer, exit. systemd restarts; target blip < 5 s.

## 4. Persistence

SQLite on NVMe, `journal_mode=WAL`, `synchronous=NORMAL`, built from the
`begin-concurrent` branch exactly as the sibling `quizz` repo does
(`third_party/sqlite`, `scripts/build-sqlite.sh`, `.cargo/config.toml` linking
it into `libsqlite3-sys`; `sqlx` as the query layer, pinned).

**What `BEGIN CONCURRENT` can and cannot do here.** It detects conflicts per
page, so it helps only when concurrent writers touch different pages. Chess
writes are made to do exactly that:

- `live_move(game_id INTEGER, ply INTEGER, mv INTEGER, PRIMARY KEY(game_id, ply)) WITHOUT ROWID`
  with **random 62-bit `game_id`** (never an auto-increment: monotonic keys
  funnel every insert into the right-most leaf and cause conflict storms). The
  journal rows of different games land on different pages.
- A **writer pool of W tasks** (default 4), each with its own connection.
  A game is pinned to `writer = game_id % W`, so one game's moves are never
  reordered. Each writer drains its queue, groups up to 512 ops or 20 ms, and
  commits them in one `BEGIN CONCURRENT … COMMIT`; on `SQLITE_BUSY_SNAPSHOT` it
  retries the whole batch with jittered backoff (metrics per retry).
- At game end one transaction: insert `game` (moves packed into a BLOB with
  headers), update two `rating` rows and two `user_stat` rows, delete the
  `live_move` rows. A finished game is immutable.
- `W` is a config value. `arena-bench write` compares W=1 and W=4/6; if W>1
  does not win, ship W=1 (same code path, still correct).
- Never block a game actor on the writer. Queue per writer is bounded
  (65 536 ops). If it fills, the server **sheds new games** (503 on seek) and
  alerts; it never drops a move already acknowledged.

Reads use a separate sqlx read pool (6 connections, `query_only`). Hot
read-mostly views (leaderboards, top games, tournament standings) are cached in
memory (`ArcSwap`) and refreshed by a task every 5-60 s.

Schema (details in the first migration, owned by `arena-db`): `user`,
`credential`, `session`, `rating(user_id, perf, glicko mu/phi/sigma, nb)`,
`season`, `season_player(season_id, user_id, mu, phi, sigma, games, wins, distinct_opponents, last_game_at)`,
`season_pair(season_id, user_a, user_b, games)` (collusion cap), `trophy`,
`sponsor`, `sponsor_stat(sponsor_id, day, clicks, impressions)`, `audit_log`, `admin_review_note`,
`game`, `live_move`, `tournament`, `tournament_player`, `tournament_pairing`,
`ban`. Money and PII: email optional, stored lower-cased, never logged.

## 5. Security

- Passwords: argon2id on a **dedicated 2-thread blocking pool** (so logins
  cannot starve the runtime); sessions: 256-bit opaque token, only its hash
  stored; cache hot sessions in memory.
- Guests: unrated, no email, capped games/day per IP.
- Rate limits (`governor`): per IP and per account on auth, seek, chat;
  per-socket message bucket; max sockets per IP (default 40, tunable).
- Inbound validation is total: unknown topics, oversize frames, malformed
  JSON close the socket with a code, never panic. `#![forbid(unsafe_code)]`
  in every crate except the SQLite FFI shim.
- Chat: length cap, profanity filter hook, per-game mute; moderation
  endpoints behind a `moderator` permission (check permissions, not role names).
- Cheat detection is out of scope for the server tier; the journal/PGN export
  feeds an **offline** engine-analysis worker later, never the 6 cores here.
- Secrets only from env or files; never in repo, logs or URLs.

## 6. Frontend (`web/`)

SvelteKit 5 (runes) + `adapter-static` SPA, TypeScript strict, Tailwind v4,
dark and light, keyboard-first, mobile-first, i18n (en + vi) from day one.

- **Board** is a purpose-built Svelte component (pointer-events drag and
  click-click, premoves, arrows, highlights, promotion dialog, animation via
  CSS transforms, no layout thrash, one SVG layer). Piece art from a
  permissively licensed set. _Open owner decision:_ using GPL-3 chessground
  would make this project GPL-3; default is the own board (see
  `docs/portal/DECISIONS.md` D-04).
- Types are generated from Rust (`utoipa` → OpenAPI → `openapi-typescript`;
  WS messages via `ts-rs`). Never hand-edit generated code.
- Pages: home (season countdown + live top 10 + podium of past champions + sponsors by tier + play now + next tournaments), lobby (create seek, quick pairing, live games), game (board,
  clocks, move list, chat, offers, resign, rematch, results), tournaments
  (list, detail, standings), profile (ratings graph, history), leaderboards,
  login/register, settings, spectate/TV, 404.
- Perf budget: first load ≤ 150 KB JS gzip on the game route, LCP < 1.5 s on
  4G, board move-to-paint < 16 ms. Service worker caches the shell; socket
  reconnect is invisible to the user.

## 7. Operations

- `mimalloc`, `lto="fat"`, `codegen-units=1`, `panic="abort"` is **not** used
  (a panicking game actor must not kill the server: tasks are wrapped, the
  game is aborted-and-journaled, the panic counted).
- systemd unit: `LimitNOFILE=1048576`, `TasksMax=infinity`, `Restart=always`,
  `MemoryMax=10G`; sysctl: `somaxconn`, `tcp_max_syn_backlog`, `tcp_mem`,
  `fs.file-max`, `net.ipv4.ip_local_port_range` (also on load generators),
  `tcp_keepalive_time=60`.
- Metrics (Prometheus, bound to localhost): sockets, games, per-shard actor
  queue depth, move latency histogram, writer queue depth/batch size/retries,
  pairing wait, GC-free RSS. JSON logs via `tracing`. Grafana dashboard JSON
  in `observability/`.
- Backups: `sqlite3 .backup` hourly to local + rclone to R2, restore drill in
  `docs/portal/RUNBOOK.md`.
- Deploy: static to Cloudflare Pages (`wrangler pages deploy`), server binary
  by `scripts/release.sh` (build in Docker, scp, atomic symlink swap,
  `systemctl restart`).

## 8. Repository layout

```
Cargo.toml                workspace
crates/arena-core/        pure logic: game state machine, clocks, lag comp,
                          Glicko-2, pairing, arena scoring, move packing. No IO.
crates/arena-db/          sqlite build glue, migrations, BEGIN CONCURRENT tx engine,
                          writer pool, read queries
crates/arena-server/      axum app: sockets, hub, actors, lobby, tournaments, auth, REST
crates/arena-bench/       load-test bot and capacity scenarios (separate binary)
web/                      SvelteKit SPA
third_party/sqlite/       begin-concurrent branch (submodule or script-fetched)
deploy/                   systemd, sysctl, cloudflare, release script
docs/                     ARCHITECTURE, PROTOCOL, DECISIONS, CAPACITY, RUNBOOK
```

## 9. Delivery slices (owner of each is a Sonnet `implementor`; Opus advises/reviews)

| #   | Slice                                                 | Crate/dir                         | Effort                   | Review                       |
| --- | ----------------------------------------------------- | --------------------------------- | ------------------------ | ---------------------------- |
| 0   | Contract: this doc, `PROTOCOL.md`, workspace skeleton | root                              | orchestrator             | Opus advise                  |
| 1   | `arena-core`                                          | `crates/arena-core`               | medium                   | orchestrator                 |
| 2   | `arena-db`                                            | `crates/arena-db`                 | high                     | Opus review                  |
| 3   | `arena-server`                                        | `crates/arena-server`             | high                     | Opus review                  |
| 4   | `web`                                                 | `web/`                            | medium (low for styling) | orchestrator + browser check |
| 5   | `arena-bench` + capacity run                          | `crates/arena-bench`              | medium                   | orchestrator                 |
| 3b  | Season engine, sponsors, admin (server + db)          | `crates/arena-server`, `arena-db` | high                     | Opus review                  |
| 6   | Deploy and runbook                                    | `deploy/`, `docs/portal/RUNBOOK.md`      | medium                   | Opus review                  |

1 and 2 run in parallel (disjoint crates); 3 follows once 1 and 2 expose their
public API; 4 starts as soon as `PROTOCOL.md` is frozen and runs beside 3 against a mock server.
