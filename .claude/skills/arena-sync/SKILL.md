---
name: arena-sync
description: Rules for the arena-server REST client (server/arena), the request lane, the feed cursor, the standings mirror, the ban reconciler and test fixtures. Open before touching server/arena or server/sync.
---

# Arena client and sync engine

Read `docs/portal/ARCHITECTURE.md` §4 and the arena wire contract `docs/PROTOCOL.md` §6 (REST) and
§8 (public HTTP) first (only those sections).

1. **Who calls what.** Only `server/sync` jobs and audited admin actions call `/api/v1`, through
   `server/arena`. Pages and loads never call arena; they read the SQLite mirror. The browser
   reaches arena only over `/ws`, `/watch` and `/pub/v1`.
2. **One lane.** Every `/api/v1` call goes through the client's single request lane:
   `Authorization: Bearer <key>` with the key read from a file at start (never logged,
   never in the client bundle), per-call timeout, abort on shutdown; `429` pauses the lane
   (respect the budget of 50/s, burst 100), `503 busy`/`warming` retries with jittered backoff.
   Never log the key, a ticket or a full URL with a query of user data.
3. **Parse at the boundary.** One zod schema per response in `arena/schemas.ts`; unknown fields
   ignored; a bad item is counted and skipped, never crashes a job. Ids: users are canonical
   decimal strings `1..=2^53-1`, games 8 base62 characters; times are ms, clocks centiseconds.
   Errors are `{code, message}`; map `code` to typed errors.
4. **Feed cursor** (`server/sync/jobs/arena-feed.ts`).
    - **Reading the feed:** `GET /api/v1/feed?after_seq=&limit=200&moves=1` lists archived games
      in commit order; continue from `next_seq`. Never page by game id. With `moves=1` each item
      carries its `moves` and `clk` (the `games/{id}` shape), so the job makes no per-game read.
      Games are stored once (archived games never change); `GET /api/v1/games/{id}` serves only
      an admin retry and the re-anchor.
    - **Cursor:** `sync_state[arena_feed:seq]` is the last `seq` mirrored, and
      `sync_state[arena_feed:head]` is the id of the game at that seq (`''` when it was unreadable).
    - **Fence:** every run first asks for `after_seq = seq - 1, limit = 1`. It must return the head
      game at `seq`. A mismatch means arena was restored and its seqs are being reused: the run
      fails, keeps the cursor, and says to re-anchor.
    - **Validation:** a page is checked whole before anything is written. Refuse it if it would
      move the cursor back, if an item is outside `(prev, next]` or out of order, or if the item at
      `next_seq` is missing (an unreadable last item is accepted and rejected).
    - **Writes:** the page is written in chunks of 50 games, with a yield between chunks. Each
      chunk is one transaction that compare-and-sets the cursor and head to its last item, and
      writes the games, `game_side` rows, `rating_dirty` marks and `feed_reject` rows. So a crash
      replays at most the rest of one page, and a replay changes nothing (idempotent by `seq`).
    - **Bad items:** each game is written in a savepoint. A constraint it breaks becomes its
      `feed_reject` row; any other error fails the chunk.
    - **Re-anchor** (`server/sync/reanchor.ts`, RUNBOOK "arena restored"): binary-search the
      mirror for the last game arena still serves (`games/{id}`, about log2(games) requests). Then,
      in one audited transaction, drop the mirrored games after it, re-mark their players'
      ratings, and compare-and-set the cursor and head back to it.
5. **Standings mirror.** `GET /api/v1/seasons/{id}/standings` replaces the mirrored rows for that
   season in one transaction, keeping `updated_ms` and `final`; `503 warming` keeps the previous
   rows. The portal never recomputes the ladder rating (arena D-56); at freeze it stores a hash of
   the final standings. Final-stage scores, tie-breaks and podium are pure functions in
   `server/season` over mirrored fixture games.
6. **Ban reconciler.** A ban is a portal row written in the same transaction as its audit entry;
   an outbox item calls `POST /api/v1/revoke` (`until_ms`) and `DELETE /api/v1/revoke/{user}`
   lifts it. Arena's deny list is in memory, so a job re-pushes every active ban every 30 s;
   the ticket endpoint refuses banned users independently.
7. **Health.** Every run writes `sync_run` (status, items, duration, error, pauses); expose lag
   per job (feed lag in `seq` and seconds); stale banner at 3x cadence; when arena is down the
   portal keeps serving the mirror.
8. **Tests.** Unit tests stub the lane with recorded or handwritten fixtures (pages, empty
   pages, `429`, `503 warming`, a malformed item, a duplicate page after a crash) and use
   `vi.useFakeTimers()`; no real sleeps. E2E runs the real arena binary with
   `--dev-memory-journal` (no REST API without a store: drive REST scenarios with fixtures).
