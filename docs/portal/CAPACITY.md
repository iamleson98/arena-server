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

## Not measured (do before launch; `docs/portal/LAUNCH-CHECKLIST.md` item 10)

- HTTP throughput and latency of the origin and through Cloudflare; the "1 000 concurrent visitors,
  p95 < 300 ms origin" in ARCHITECTURE §1 is a **design target**, not a result.
- Cache hit ratio at the edge; origin requests per second at a cache miss storm after a purge.
- Process memory (RSS) at idle, under load and after 24 hours; the `MemoryHigh=768M` / `MemoryMax=1G`
  in `chess-arena.service` are starting values, not derived from a measurement.
- Event-loop lag of the live process with sync running against the real arena-server.
- Database and WAL size per season; `backup.ts` duration at that size; disk growth per week.
- The behaviour of a restart (`restart` during a running arena): time to healthy, requests dropped.

Record each new measurement above: command, machine, date, the number, and what it does not show.
