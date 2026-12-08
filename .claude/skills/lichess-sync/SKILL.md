---
name: lichess-sync
description: Rules for the Lichess client, the request lane, sync jobs, the mock Lichess server and recorded fixtures. Open before touching server/lichess or server/sync.
---

# Lichess client and sync engine

Read `docs/ARCHITECTURE.md` §4 and `docs/LICHESS.md` (only those) first.

1. **One lane.** Every Lichess call goes through `lichess/lane.ts`: serialised, mandatory
   `User-Agent`, min gap 250 ms, `429` pauses the whole lane 60 s then doubles (cap 15 min),
   jittered retries on network errors, per-call timeout, abort on shutdown.
2. **Parse at the boundary.** One zod schema per response in `lichess/schemas.ts`; NDJSON is
   consumed line by line (never buffered); an unknown field is ignored, a bad line is counted
   and skipped, a stream that yields no valid line fails the job.
3. **Jobs are idempotent and resumable.** Upsert by Lichess ids; cursors in `sync_state`;
   a lease row (`sync_job.lease_until`) stops overlap; a crash mid-job leaves consistent
   data because each batch is one transaction.
4. **Authoritative = finished.** Running-tournament rows are `final=0`; only results fetched
   after Lichess reports `finished` set `final=1`. Re-sync schedule: +10 min, +1 h, +24 h,
   then daily for 7 days. Store a snapshot (`lichess_snapshot`) of what decided a result.
5. **Organizer actions** (create tournament, accept join request, terminate): write an intent
   row with an idempotency key first, call Lichess, then record the outcome; on a timeout,
   reconcile through the team's tournament list before retrying. Audit each.
6. **Pages never call Lichess.** Routes read the mirror and show `fetched_at`.
7. **Health:** every run writes `sync_run` (status, items, duration, error, pauses); expose lag
   per job; stale banner at 3x cadence; degraded mode keeps reading the mirror.
8. **Tests without the network:** a mock Lichess server (`tests/mock-lichess/`) implements the
   endpoints in `docs/LICHESS.md` from recorded or handwritten fixtures, including 429s, slow
   streams, malformed lines, a cheater closed after a tournament ended, and an outage.
   Unit tests use `vi.useFakeTimers()`; no real sleeps, no real Lichess in CI.
