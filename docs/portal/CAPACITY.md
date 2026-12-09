# Capacity

**Rule (AGENTS.md): a capacity claim needs a measurement, recorded here.** This file contains only
numbers that were measured, with how, where and when. Anything not in the "Measured" section is
**unmeasured** and must not be quoted to the owner, sponsors or players as a capacity.

## Measured: unit-level step durations (`bun run test:perf`)

- **Command**: `cd web && bun run test:perf` (`PERF=1 vitest run`, files `tests/sync/perf.test.ts`,
  `tests/standings/perf.test.ts`, `tests/portal/perf.test.ts`; in-memory or temp SQLite, 600 players x
  16 tournaments, 5 000 result rows, a 4 999-member roster).
- **Machine**: a developer laptop (Apple M2 Pro, 10 cores, 16 GB, macOS, Node 26.12.0, Bun 1.4.3),
  **under heavy load from other processes** (load average about 21 at the time). **Not the production
  server and not through HTTP.** 2026-11-18.
- Five runs in a row, one value per step as printed (min .. max across the runs). Two of the five
  failed one or two budget assertions because of the load (a transaction over 100 ms, a read model over
  its budget), which is why these tests are not part of the blocking suite:

| Step                                                                                                         | Result (ms)                             | Budget in the test        |
| ------------------------------------------------------------------------------------------------------------ | --------------------------------------- | ------------------------- |
| finalize 5 000 rows, first final: longest sync transaction / event-loop lag                                  | 6.6 .. 117 / 9 .. 169                   | 100 (longest transaction) |
| finalize 5 000 rows, re-sync with every row changed: longest transaction / lag                               | 2.7 .. 98 / 15 .. 135                   | 100                       |
| `applyProfiles` 300 users: longest transaction / lag                                                         | 3 .. 77 / 5 .. 112                      | 100                       |
| mirror a 4 999-member roster: longest transaction / lag                                                      | 1.6 .. 12 / 4 .. 54                     | 100                       |
| standings recompute: load from the mirror                                                                    | 30 .. 72                                | 100                       |
| standings recompute: pure scoring (600 players)                                                              | 31 .. 170                               | 100                       |
| standings recompute: replace `season_standing` (one transaction)                                             | 26 .. 86                                | 100                       |
| live projection                                                                                              | 41 .. 67                                | 100                       |
| `GET /api/live/standings` handler (no network)                                                               | 18 .. 61                                | 100                       |
| portal read models, median: `getHome` / `getStandings` page of 50 / `getTournament` 100 of 600 / `getPlayer` | 1 .. 11 / 2 .. 6 / 2 .. 23 / 0.7 .. 2.6 | 20                        |
| `verifyAuditChunk` 500 rows                                                                                  | 1.5 .. 3.4                              | 20 (one step)             |

What this does support: every synchronous step is a few milliseconds to a few tens of milliseconds
on an unloaded machine, with variance dominated by machine load. What it does **not** support:
any number of concurrent visitors, any request rate, any memory figure, or any server sizing.

## Measured: ops scripts on the demo database (`bun run seed:demo`)

The demo database is about 0.5 MB, so these only show the scripts run, not how long they take at
production size: `backup.ts` snapshot 9 .. 48 ms (`VACUUM INTO` + `integrity_check`), `audit-verify.ts`
and `audit-head.ts` on 3 audit rows, `gc.ts` 5 logos kept.

## Measured: sign-in hashing (`scripts/perf/scrypt-verify.ts`)

- **Command**: `cd web && bun scripts/perf/scrypt-verify.ts 5 1 4 8 16`, then
  `bun scripts/perf/scrypt-verify.ts 5 1 2 4` for the 2-in-flight row: back-to-back
  `verifyPassword` calls with the production parameters (scrypt N = 2^15, r = 8, p = 1, 64-byte key,
  32 MiB of memory per check), 5 seconds at each number of checks in flight.
- **Machine**: a developer laptop (Apple M2 Pro, 10 cores, macOS, **Bun 1.4.6**; Node is not
  installed there, so the production runtime was not measured), load average about 2.7 (first run)
  and 4.8 (second run), 2026-12-09. **Not the production server.**

| Checks in flight | Checks per second | Median per check (ms) |
| ---------------- | ----------------- | --------------------- |
| 1                | 21.5              | 46.0                  |
| 2                | 40.6              | 48.8                  |
| 4                | 79.5              | 49.9                  |
| 8                | 133.3             | 58.8                  |
| 16               | 147.5             | 86.3                  |

The second run gave 22.1 and 80.3 checks per second at 1 and 4 in flight, within 3 % of the first.
Under Node, asynchronous scrypt runs on the libuv thread pool, shared with file and DNS work.
`chess-arena.service` sets `UV_THREADPOOL_SIZE=2`, so sign-in hashing cannot take every core from
the request loop and arena-server: at most 2 checks run at once, the **2-in-flight row is the
ceiling** of the production process, and hashing uses at most 2 x 32 MiB of memory. Bun runs more
at once, so its rows above 2 do not apply.

**Sizing rule for the sign-in limits** (`web/src/lib/server/auth/rate-limit.ts`):

- `authLimits.signinGlobal` (untrusted clients): refill = half the 2-in-flight rate, rounded down
  to a multiple of 5; burst = 5 seconds of refill. From the row above, that is **20 per second,
  burst 100**. It was 40 per second with burst 200 while the pool was 4 threads, and 5 per second
  with burst 300 before any measurement.
- `authLimits.signinDeviceGlobal` (browsers with a valid known-device cookie of the account, with
  limiters of their own): a quarter of the untrusted refill, with the same 5-second burst: **5 per
  second, burst 25**. It comes out of the half kept free.
- Together that is 25 checks per second. The remaining 15 or so per second stay free for sign-ups,
  resets, password changes, password re-entry on `/me` and the pool's other work.

Spending `signinGlobal` at the per-IP rate (0.5 per second) takes about 40 addresses; a full burst
clears in about 2.5 seconds of hashing. A known device needs a cookie that only a correct sign-in to
that account issues, and it does not share these buckets, so a flood of untrusted guesses cannot
lock the owner's browser out. Past a limit the answer stays a 429 (a Turnstile challenge is an open
owner decision).

What this does **not** show is the production host's rate. Before launch, run
`UV_THREADPOOL_SIZE=2 node scripts/perf/scrypt-verify.ts 5 1 2` there and re-derive both limits with
the same rule.

## Measured: ticket limiter (`scripts/perf/ticket-limiter.ts`)

- **Command**: `cd web && bun scripts/perf/ticket-limiter.ts` (three runs): one ticket for each of
  100 000 distinct players against `ticketLimits.user` (`web/src/lib/server/ticket/grant.ts`,
  `maxKeys: 100_000`), the heap measured after a forced collection before and after.
- **Machine**: the same developer laptop as above (Apple M2 Pro, **Bun 1.4.6**; Node is not installed
  there), 2026-12-09. **Not the production runtime.**
- **Result**: **12.4 MB of heap at 100 000 keys (124 B per key)**, the same in all three runs; filling
  all keys took 10-12 ms. A 100 001st player shares the overflow bucket, as designed.

Why 100 000: with the default 10 000 keys, a mass reconnect (an arena restart) would put every player
after the 10 000th into one shared overflow bucket of 6 tickets, refusing almost all of them for
minutes. Idle buckets (refilled after 60 s) are swept when the map is full, so the map stays near the
number of players asking within a minute. Before launch, re-run it on the production host with
`node --expose-gc scripts/perf/ticket-limiter.ts` (V8 may differ from the figure above).

## Measured: arena feed backfill (`web/tests/sync/perf.test.ts`)

- **Command**: `cd web && bun run test:perf -- tests/sync/perf.test.ts --silent=false` (five runs).
  The real `arena_feed` job (client, lane, zod, chunk transactions) mirrors 10 000 archived games of
  40 plies from seq 0. A fake arena serves them in pages of 200 with `moves=1`, in the same process.
  The job writes each page in chunks of 50 games (`FEED_CHUNK`). Each chunk is its own transaction
  and compare-and-set of the cursor, and the job yields to the loop between chunks. The portal
  database is a WAL file with the production pragmas. Games are spread over 1 000 players, and every
  game is rated, so each one writes 1 `game` row, 2 `game_side` rows and 2 `rating_dirty` upserts.
- **Machine**: the same developer laptop as above (Apple M2 Pro, 10 cores, 16 GB, **Bun 1.4.6**),
  2026-12-09. **Not the production runtime and not over the network**: the fake arena's
  `JSON.stringify` of each page runs on the same event loop, so the figures are a little
  pessimistic for the portal and say nothing about arena's own read time (`docs/CAPACITY.md`, the
  `moves=1` page).
- **Result** (min .. max over five consecutive runs). Each game is written in its own savepoint,
  so a constraint failure rejects only that game:

| Measure                                                         | Result                                                                              |
| --------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| backfill throughput                                             | **5 780 .. 5 990 games/s** (10 000 games in 1.67 .. 1.73 s, 5 job runs of 10 pages) |
| chunk transaction (50 games), p50                               | 7.2 .. 7.4 ms                                                                       |
| chunk transaction, p99 over 200 chunks                          | 13.0 .. 13.3 ms (max 17 ms; budget in the test: 50 ms)                              |
| event-loop delay p99 (`http/loop-delay.ts`) during the backfill | **8.0 .. 9.4 ms** (max 12 ms)                                                       |

The load average was 16 to 18 throughout, from other processes on the machine. Four runs just
before these, during a burst of that load, were 2 to 4 times slower and failed the 50 ms budget
(chunk p99 97 .. 225 ms). They measure the machine, not the job.

History on the same machine:

- One 200-game transaction per page: 25 ms p50, 36 .. 71 ms p99, event-loop p99 13 .. 53 ms.
- 50-game chunks without per-game savepoints: 6.1 ms p50, 11 .. 18 ms p99, event-loop p99
  8 .. 14 ms, 6 750 .. 7 000 games/s.
- The savepoints cost about 1.2 ms per chunk (about 15 % of the throughput).

The longest blocking steps are one 50-game chunk and the parse of one 200-game page. A season of
1 million games would take about 3 minutes to backfill at this rate.

A crash between two chunks leaves the cursor and the head on the last committed chunk. The next
run's fence check passes on that head, and the feed resumes right after it
(`tests/sync/arena-feed.test.ts`). In steady state the job reads one short page every 5 s, plus a
fence check (a one-game feed request).

Before launch, re-run this on the production host under Node. These figures do **not** cover
arena's read time, the network, or the rating refresh that follows a backfill: `arena_ratings`
makes one request per marked (player, perf). After a backfill of 1 000 players that is 1 000
requests, at about 20 per second, so about 50 s.

## Measured: mirror pages (`scripts/perf/mirror-loads.ts`)

- **Command**: `cd web && bun scripts/perf/mirror-loads.ts` (two runs): a migrated SQLite file with
  5 000 users and 100 000 archived games (200 000 `game_side` rows, ratings for every player), ten
  heavy players in one game of ten (977-1 113 games each), then 2 000 calls per load on random keys:
  `getPlayer` (`/players/[name]`: ratings, three perf histories of up to 200 points, a page of 20
  games, trophies) and `getMirroredGame` (`/game/[id]` on a mirror hit).
- **Machine**: the same developer laptop as above (Apple M2 Pro, **Bun 1.4.6**; Node is not installed
  there), 2026-12-09. **Not the production runtime.**
- **Result** (p50 / p95 / p99, ms; the second, warm run; the first run's p95 was 1.3-3.4 ms while the
  JIT warmed up):

| Load                                        | p50  | p95  | p99  |
| ------------------------------------------- | ---- | ---- | ---- |
| `getPlayer`, first page, random player      | 0.34 | 0.48 | 2.71 |
| `getPlayer`, first page, heavy player       | 0.50 | 0.64 | 3.19 |
| `getPlayer`, next keyset page, heavy player | 0.50 | 0.59 | 0.70 |
| `getMirroredGame`, random game              | 0.07 | 0.08 | 0.11 |

The game list reads `game_side_list` as a covering range scan and the histories read
`game_side_hist` (`EXPLAIN QUERY PLAN`), so a page costs the same at any depth. Both pages are
edge-cached (the profile 30 s, a replay a day), so the origin sees these loads at most once per page
per TTL. Before launch, re-run it on the production host with `node scripts/perf/mirror-loads.ts`.

## Measured: Portal (web) origin (`web/scripts/load/`, k6)

- **Machine**: a 10-core developer Mac (Apple M2 Pro, macOS), **Node 24.22.1** (the one bundled with
  Zed; Node 26 is not installed there), k6 on the same machine, 2026-12-09. Other agents were
  building and testing on it at the same time: run-to-run noise is large (the same build gave p99
  9 ms or 179 ms at 200 rps). **Not the production server; the production numbers come in slice 8.**
- **Setup**: `bun run build`, a fresh demo database (`DATABASE_PATH=./data/load.db bun run
seed:demo`: one live season, 40 players), `sh scripts/load/run-server.sh` (`node build` on
  127.0.0.1:4173, `ADDRESS_HEADER=CF-Connecting-IP`, `scripts/load/loop-monitor.mjs` preloaded to log
  the event-loop delay p99 and the RSS every 5 s). No Cloudflare in front: every request is an origin
  miss. Before = the branch before the caching slice; after = with it (memoised home, standings
  page 1 and live endpoint, prepared statements, SQLite pragmas, `__data.json` cacheable).
- **Not measured**: Lighthouse (not installed), anything through Cloudflare, the production host.

**(a) Origin misses**, `k6 run -e RATE=<n> scripts/load/origin-mix.js`, 30 s per rate. Mix: 25 % home,
20 % standings page 1, 10 % standings `?q=`, 15 % a player, 10 % a tournament, 20 % `__data.json` of
home or standings. Latency in ms; loop = highest 5-second event-loop delay p99 during the run;
RSS at the end of the run. Before used 8 player pages, after all 40 (a seed change in between).

| rps | before p95 / p99         | before loop / RSS | after p95 / p99              | after loop / RSS     | errors (both) |
| --- | ------------------------ | ----------------- | ---------------------------- | -------------------- | ------------- |
| 50  | 10.0 / 16.3              | 6.7 / 345 MB      | 7.6 / 9.4                    | 5.5 / 322 MB         | 0 %           |
| 100 | 10.9 / 31.4              | 14.4 / 362 MB     | 5.5 / 7.0                    | 4.7 / 341 MB         | 0 %           |
| 200 | 15.7 / 179               | 17.7 / 412 MB     | 4.5 / 6.4-6.8                | 4.3 / 422-449 MB     | 0 %           |
| 400 | 29.5-51.1 / 44-107       | 56.1 / 522 MB     | 5.0-5.1 / 11-11.7            | 3.8-3.9 / 446-456 MB | 0 %           |
| 800 | 735 / 870, 44.6 % failed | 462 / 581 MB      | 1 100 / 1 230, 26.3 % failed | 676 / 767 MB         | saturated     |

The origin is one Node process (one core): it saturates between 400 and 800 rps of misses either
way; with the production options (`NODE_OPTIONS=--max-old-space-size=384`, `UV_THREADPOOL_SIZE=2`)
400 rps held (p95 7.9 ms, RSS 319 MB) and 600 rps did not (p95 1.29 s, 6.5 % failed). Below 200 rps the
difference is within the noise; at 400 rps the caching slice took p95 from 30-51 ms to 5 ms and the
loop p99 from 56 ms to 4 ms. Idle RSS: 210-235 MB.

**(c) `/api/me`**, `k6 run -e COOKIE=<dev session> scripts/load/me.js`: 20 rps anonymous plus 20 rps
with one session, 30 s, each request from a random `CF-Connecting-IP`.

|        | anonymous p95 / p99 (ms) | anonymous errors | session p95 / p99 (ms) | session 429 |
| ------ | ------------------------ | ---------------- | ---------------------- | ----------- |
| before | 3.7 / 4.6                | 0 %              | 3.8 / 4.6              | 85 %        |
| after  | 3.6 / 4.6                | 0 %              | 3.8 / 4.6              | 85 %        |

Latency is the same; the change is that an anonymous request no longer spends any limiter (the
global `/api/me` budget stays for signed-in players). The 85 % of 429 on the session side is the
per-user limit (1 per second, burst 60) doing its job against one user asking 20 times a second.

**(d) Live polling**, `k6 run scripts/load/live-poll.js`: 600 virtual tabs, each polls
`/api/live/standings?limit=50` with its ETag and `/api/season/status` every 10-14 s (first poll spread
over 12 s), 60 s, about 81 requests per second, 0 errors.

|        | live p95 / p99 (ms) | status p95 / p99 (ms) | loop p99 (max) |
| ------ | ------------------- | --------------------- | -------------- |
| before | 4.8 / 6.3           | 2.4 / 3.3             | 4.8 ms         |
| after  | 2.8 / 4.0           | 1.4 / 2.1             | 2.2 ms         |

All 600 tabs starting in the same millisecond reset about 10 % of the connections on macOS (listen
backlog 128), before and after: an artefact of the client, not of the origin (cloudflared keeps a
few long-lived connections to it).

**Client JavaScript** (`bun run build`; the entry plus the statically imported chunks of the route,
brotli files written by adapter-node): home **94.0 KiB** brotli (278.9 KiB raw, 46 files), `/play`
**131.9 KiB** brotli (415.7 KiB raw, 45 files). `chess.js` is only in the chunk shared by the
`(arena)` routes (`c`, `game/[id]`, `play`, `watch`), checked in
`.svelte-kit/output/client/.vite/manifest.json`.

## Not measured (do before launch; `docs/portal/LAUNCH-CHECKLIST.md` item 10)

- HTTP throughput and latency of the origin on the production host and through Cloudflare (the
  dev-Mac origin numbers above do not transfer); the "1 000 concurrent visitors, p95 < 300 ms
  origin" in ARCHITECTURE §1 is a **design target**, not a result.
- Cache hit ratio at the edge; origin requests per second at a cache miss storm after a purge.
- Process memory (RSS) at idle, under load and after 24 hours; the `MemoryHigh=768M` / `MemoryMax=1G`
  in `chess-arena.service` are starting values, not derived from a measurement.
- Event-loop lag of the live process with sync running against the real arena-server.
- Database and WAL size per season; `backup.ts` duration at that size; disk growth per week.
- The behaviour of a restart (`restart` during a running arena): time to healthy, requests dropped.

Record each new measurement above: command, machine, date, the number, and what it does not show.
