# Architecture (hybrid: Lichess plays, our portal runs the season)

One **SvelteKit 5 full-stack app** (TypeScript, `adapter-node`) on the OVH VPS, SQLite for
state, the `sui` component library for UI, Cloudflare in front. Chess itself (clocks,
rules, pairing, anti-cheat) stays on Lichess. Requirements: `docs/portal/FEATURES.md`; API facts:
`docs/portal/archive/lichess-portal/LICHESS.md`. The earlier own-platform design is archived in `docs/portal/archive/own-platform/`.

## 1. Shape

```
 browser ─► Cloudflare (proxy, cache, WAF, rate rules) ─► cloudflared (127.0.0.1 only)
                                                        │
                       OVH VPS: one Node process (SvelteKit adapter-node)
                         ├ routes: public pages (SSR + edge-cacheable, locale in path), /admin/**, /api/time, /api/me, /r/[id], /healthz
                         ├ hooks: session, CSRF/Origin, rate limit, security headers
                         ├ server/lichess  (typed client, one request lane, fixtures)
                         ├ server/sync     (scheduler + jobs, outbox, health)
                         ├ server/season   (pure scoring, lifecycle, finalist stats)
                         ├ server/db       (SQLite WAL, Drizzle, migrations)
                         └ media/          (validated sponsor logos, content-hashed)
 Lichess API ◄── sync jobs, OAuth login, dedicated organizer account token (tournament creation, team approval)
```

- Load is tiny (read-mostly pages, one polling lane to Lichess). Design for **1 000
  concurrent visitors with p95 < 300 ms on the origin and a ~100 % edge-cache hit on the
  anonymous home page**; correctness and security matter far more than throughput.
- Single process, single SQLite file: no Redis, no queue, no second service. Background
  work runs in the same process under an exclusive `flock` on a pidfile (a second instance
  refuses to start); `sync_run` keeps history. better-sqlite3 is synchronous: every request or
  job step stays under ~20 ms, event-loop lag is exposed, and `VACUUM INTO` and any
  full-season recompute run in a `worker_thread` with its own connection.

## 2. Repository layout

```
web/ (the whole app; repo root holds docs, deploy, scripts)
  src/routes/              thin pages, +page.server.ts loads, form actions
  src/lib/components/      portal components (composition of sui)
  src/lib/features/<f>/    feature logic (season, tournaments, sponsors, admin)
  src/lib/i18n/            vi (default) + en
  src/lib/server/db/       schema, migrations, queries
  src/lib/server/lichess/  API client, zod schemas for responses, recorded fixtures
  src/lib/server/sync/     jobs, scheduler, rate-limit lane, health
  src/lib/server/season/   scoring, lifecycle, eligibility, finalist report (pure, tested)
  src/lib/server/auth/     OAuth PKCE, sessions, roles, admin step-up
  src/lib/server/media/    logo validation and storage
  vendor/sui               git submodule github.com/iamleson98/sui (never edit)
  tests/ e2e/              vitest, playwright (mock Lichess server)
deploy/                    systemd, cloudflared, backup, release script
docs/
```

`sui` is consumed as source exactly as `class-management/lms-web` does (package.json `imports`
for `#lib/sui/*`, `#lib/components/ui/*`, vite config and `sui-shared-deps.ts`); copy that
setup, do not reinvent it.

## 3. Data model (SQLite, Drizzle; snake_case; ids are text/ULID unless Lichess ids)

| Table                                | Purpose                                                                                                                                                                                                                                      |
| ------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `user`                               | `lichess_id` PK, username, title, created_at_lichess, flags (`disabled`, `tos_violation`), `last_profile_sync_at`, our `role` set                                                                                                            |
| `session`                            | hashed token, user, created/expires/last_seen, ip hash, ua, `admin_verified_until`, `session_net_hash` (/24 hash with season salt, participants only, kept until the appeal window closes)                                                   |
| `oauth_state`                        | PKCE state + verifier (10-min TTL, single use)                                                                                                                                                                                               |
| `organizer_token`                    | encrypted Lichess token of the dedicated organizer account (AES-GCM, key from env, never in backups), scopes, expiry                                                                                                                         |
| `season`                             | name, perfs/time-control scope, `starts_at`, `ends_at`, `status`, `frozen_at`, `review_ends_at`, config JSON (best-N, points table, eligibility, multipliers, K, min field, weekly cap, min counted tournaments), `rules_version`, `team_id` |
| `season_participant`                 | season, user, `joined_at`, rules accepted (version, at; re-acceptance on material change), `status` (pending/active/removed/dq), reason                                                                                                      |
| `tournament`                         | `lichess_id`, kind (arena/swiss), season, name, clock, `starts_at`, `minutes`/rounds, status, `finished_at`, conditions JSON, `created_by_portal`, `marker` (`[sa:<ULID>]`), `multiplier`                                                    |
| `tournament_result`                  | tournament, user, lichess rank, score/points, performance, rating, `fetched_at`, `final` flag, `rules_version`, `void_reason`                                                                                                                |
| `tournament_game`                    | game id, tournament, players, result, `clocks`/accuracy JSON (finished tournaments only; used by the finalist report)                                                                                                                        |
| `season_standing`                    | materialised: season, user, points, per-tournament breakdown JSON, rank, `computed_at` (recomputable at any time from results)                                                                                                               |
| `rating_history_snapshot`            | user, perf, peak rating since season start, source payload hash, `fetched_at` (rating-capped brackets)                                                                                                                                       |
| `podium_watch`                       | season, user, rank, `next_check_at`, `watch_until` (final + 180 days), last flag state                                                                                                                                                       |
| `trophy`                             | season, user, rank 1-3, `awarded_at`, `revoked_at`, reason; unique `(season, rank)` and `(season, user)` while not revoked                                                                                                                   |
| `sponsor`, `sponsor_stat`            | sponsors (i18n blurb, tier, media hash, link, window); daily aggregates (clicks, impressions)                                                                                                                                                |
| `sync_job`, `sync_run`, `sync_state` | job definitions (`next_run_at`), run history (status, duration, items, error, 429 pauses), cursors, the daily creation-quota counter                                                                                                         |
| `outbox`                             | side effects after a transition (pm-all, Cloudflare purge, e-mail, announcement): kind, payload, `dedupe_key` unique, status, attempts; written in the same transaction as the transition, processed idempotently                            |
| `appeal`                             | season, user, text, status, deadline, decision (audited), reply                                                                                                                                                                              |
| `announcement`                       | banner text (vi/en), window, author, linked outbox pm-all                                                                                                                                                                                    |
| `rules_version`                      | version, text (vi/en), changelog, `effective_at`, `material` flag                                                                                                                                                                            |
| `lichess_snapshot`                   | raw payload hash + body of what decided a result (final tournament results, finalist games): audit and disputes                                                                                                                              |
| `audit_log`                          | hash-chained, append-only (trigger forbids UPDATE/DELETE)                                                                                                                                                                                    |
| `flag_report`, `evidence_snapshot`   | admin notes, frozen finalist evidence at `frozen_at`                                                                                                                                                                                         |

Pragmas: WAL, `synchronous=NORMAL`, `foreign_keys=ON`, `busy_timeout`; hourly
`VACUUM INTO` backup to local disk plus off-box copy (R2), excluding the organizer key; restore drill in the runbook.

## 4. Lichess sync engine (the heart)

**Principles**: Lichess is the source of truth for chess facts; we store a normalised mirror
and recompute everything derived (standings, podium) from the mirror, so sync, scoring and
display are decoupled. Every job is idempotent (upsert by Lichess ids), resumable
(cursors in `sync_state`) and safe to run twice.

**One sanctioned path outside the lane**: the player sign-in exchange (`server/auth`: code for
token, `GET /api/account`, `DELETE /api/token`) is the only Lichess call made outside the request
lane, because it runs with the player's own one-time code and not the organizer token. It is
capped at 2 calls in flight, is refused while the lane is paused, and a 429 on it pauses the
lane (`Lane.current.reportRateLimited`), so Lichess sees one budget.

**Request lane**: one in-process lane serialises all Lichess calls (Lichess asks for one
request at a time), with priorities organizer actions > finalize > live > profiles > games
export (games exports resumable per tournament by cursor, run only when the lane is idle), adds the mandatory `User-Agent`, applies a minimum gap (≥ 250 ms),
honours `429` by pausing the whole lane 60 s then doubling on repeat (cap 15 min), retries
network errors with jittered backoff, and streams NDJSON line by line with a per-line
zod parse (an unknown field is ignored, a missing required field fails the line and is
counted, never crashes the job). Per-job time budgets stop a hung stream.

**Jobs** (cron-like, run by one scheduler tick per second comparing `Date.now()` with persisted `next_run_at`; the process `flock` prevents overlap; no deadline uses a timer, `setTimeout` is only for sub-minute delays because Node caps timers at 2^31-1 ms ≈ 24.8 days; transitions are compare-and-set UPDATEs; tested with a fake clock jumping past a deadline):

| Job                    | Cadence                                                                      | What                                                                                                                                                                                                                                                                                                                                                        |
| ---------------------- | ---------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `team_members`         | 2 min                                                                        | `GET /api/team/{id}/users`; mark joined/left; accept eligible pending requests with the organizer token; membership tracked from accepted requests and `/api/team/of/{u}` beyond the 5 000 listing limit                                                                                                                                                    |
| `tournaments_discover` | 1 min                                                                        | `GET /api/team/{id}/arena` + `/swiss`; upsert `tournament`; detect portal-created (marker) vs manual (manual scores 0)                                                                                                                                                                                                                                      |
| `tournament_live`      | 30 s while a season tournament is running                                    | `GET /api/tournament/{id}/results?nb=200` (running → `final=false`) for the live board                                                                                                                                                                                                                                                                      |
| `tournament_finalize`  | after Lichess status `finished`, then +10 min, +1 h, +24 h, daily for 7 days | full results (authoritative, `final=true`), diff vs previous snapshot, store snapshot; changed ranks trigger a standings recompute; side effects go to the outbox                                                                                                                                                                                           |
| `tournament_games`     | once after finish (and after each re-sync if results changed)                | NDJSON games with clocks/accuracy for finalist evidence; bounded by the 20-30 games/s throttle                                                                                                                                                                                                                                                              |
| `user_profiles`        | 6 h for participants, 15 min for the top 30 and finalists, on-demand at join | `POST /api/users` in batches of 300; update flags (`disabled`, `tosViolation`), ratings, `createdAt`; a newly flagged participant is excluded by our own exclusion and queued for admin confirmation; peak rating snapshot from `rating-history` for capped brackets                                                                                        |
| `standings_recompute`  | after any results change, debounced                                          | pure function over mirror → `season_standing`, publish                                                                                                                                                                                                                                                                                                      |
| `podium_watch`         | daily for 180 days after `final`                                             | re-check the top 3 profiles/flags; alert, never auto-promote                                                                                                                                                                                                                                                                                                |
| `reconcile`            | daily                                                                        | recompute vs Lichess leaderboards for finished tournaments; any mismatch is an alert, not an auto-fix                                                                                                                                                                                                                                                       |
| `season_clock`         | every tick                                                                   | compares `Date.now()` with `ends_at`: `scheduled→live→closing` at `ends_at` (compare-and-set), `closing→review` once every season tournament is finished and re-synced (compare-and-set on `status` and `frozen_at IS NULL`); overdue transitions replay in order at boot. In `review`, recompute and audit the podium diff on every re-sync or flag change |
| `outbox`               | every tick                                                                   | process pending rows by dedupe key (pm-all, Cloudflare purge by URL, e-mail), retry with backoff                                                                                                                                                                                                                                                            |

**Health**: every run writes `sync_run`; a `sync_state.lag` = now − last success per job
is exposed (admin dashboard, `/healthz`, Prometheus text on a localhost port). Public pages
render "updated N s ago" from the data's own `fetched_at`; the banner turns stale at 3×
the job's cadence. **Degraded mode**: Lichess unreachable → reads continue from the mirror,
creation features are disabled with an explanation, jobs back off; nothing user-facing
throws.

**Organizer actions** (create tournament, accept join requests, terminate) go through the
same lane, are idempotent by a client-generated ULID stored before the call and embedded as
`[sa:<ULID>]` in the tournament `description` (so a retry after a timeout cannot create a
duplicate: scan the team's list for that marker, not name+startsAt, before retrying), and are
audited. The 12-per-day creation quota is counted in `sync_state` and refused in the UI first.
A season tournament may be created only if its scheduled end ≤ `ends_at` + 3 h.

## 5. Season engine (pure, `server/season`)

- `rankPoints(table, rank, field, K)` (= `table[rank] × min(1, field / K)`, zero below the minimum
  field, swiss multiplier), `seasonScore(results, config)` (best N, weekly cap, only
  `created_by_portal`, rating-cap voids), tie-breaks (points, first places, podiums, average rank,
  lower user id; podium ties per FEATURES F4), `standings(participants, results, config, excluded)`
  (excluded users, including our own `tosViolation`/`disabled` exclusion, are removed _before_
  ranking each tournament, so everyone's ranks close up; rank follows Lichess's order among
  players with ≥ 1 game), eligibility checks, lifecycle
  state machine, `finalistStats()` (opponent concentration, repeat pairings ≥ 3, short same-winner games,
  session-net overlaps, common opponents, move-time mean/variance, accuracy summary). All pure and property-tested; the DB layer only
  loads inputs and stores outputs.
- `finalise` is one transaction: compare-and-set `review → final`, write trophies
  (unique), `podium_watch` rows, audit entry; a second call is a 409. It is refused unless, within
  the last hour, every season tournament had a final re-sync and the top 20 profiles were re-checked.
- Standing recomputation is deterministic: same mirror → same podium; a test recomputes
  from `tournament_result` rows independently and compares.

## 6. Frontend

SvelteKit 5 runes, TypeScript strict, `sui` components first (forms with
`createSuiForm` + `suiEnhance` and zod schemas, `SuiDataTable` for standings and results,
skeletons for every loading state, `SuiErrorSummary`, `setSuiStrings` wired to our i18n),
Tailwind v4 tokens, light and dark, mobile first, WCAG AA, Vietnamese default and English.

- Pages: home (season hero + countdown, top 10, next tournaments, sponsors by tier,
  past champions), season standings, tournaments (list, detail, results), player profile,
  join flow, rules (versioned, changelog), appeals, sign-in, admin console. SEO: SSR with titles/descriptions/JSON-LD.
- Locale is in the path (`/vi/...`, `/en/...`), never a cookie or `Accept-Language`. Anonymous
  HTML never emits `Set-Cookie`; personal bits (my rank, signed-in header) load client-side from
  `/api/me` (`no-store`), so one HTML page is cacheable for everyone.
- Home and public lists are `Cache-Control: public, s-maxage=30, stale-while-revalidate=120`
  (anonymous only); anything personalised is `private, no-store`. On every transition, DQ or
  finalise, affected URLs are purged through the Cloudflare API (by URL) from the outbox.
  `/r/{id}` and `/api/i` are `no-store` and bypassed in Cloudflare cache rules.
- Countdown component: offset from `GET /api/time` (`no-store`, corrected by half the RTT; never
  from HTML), `performance.now()` based, polls `/api/season/status` (`no-store` or `max-age=5`)
  every 30 s and at zero, resync on `visibilitychange`; also renders a static date text; the
  server decides state changes. Deadlines show local time plus the ICT/UTC offset.
- Sponsor impressions: `navigator.sendBeacon` to `/api/i`, aggregated in memory, flushed each
  minute, one per IP hash per day (estimates).
- Performance budget: home ≤ 120 KB gzip JS, LCP < 1.5 s on 4G, Lighthouse a11y 100.
- Load functions never call Lichess directly: pages read the mirror only.

## 7. Security

- **OAuth**: PKCE S256, `state` + verifier in a `__Host-` cookie (`SameSite=Lax`, 10-min TTL,
  single use), exact redirect URI, `redirectTo` same-origin paths only (starts with `/`, not
  `//` or `\`), `code`/`state` scrubbed from logs. The player token is used once to read
  `/api/account` and revoked right away (`DELETE /api/token`); we do not keep player tokens.
  The **dedicated organizer account's** token (team leader, scopes limited to tournament and
  join-request handling, not the owner's personal account) is the only stored token, and its
  encryption key is never in a backup: encrypted at rest (AES-GCM, key from env/file
  outside the repo), scoped minimally, rotated by re-authorising, revocable from the admin UI.
- **Sessions**: opaque 256-bit, hashed in DB, `__Host-` cookie `SameSite=Lax` everywhere,
  our own Origin check in `hooks.server.ts` on every state-changing request (SvelteKit's
  built-in CSRF covers forms only, so JSON `+server.ts` POST/PUT/DELETE need it), form actions
  with CSRF protection kept on, `ORIGIN=https://<domain>`, `BODY_SIZE_LIMIT=2M` (global: adapter-node has no per-route limit, so it must leave room for a sponsor logo upload; the 1 MB logo limit itself is enforced in code, `server/sponsors/media.ts`), strict CSP
  (no inline script, `frame-ancestors 'none'`, `img-src 'self'`), HSTS, nosniff.
  The session cookie is set at sign-in with Max-Age equal to the hard lifetime (90 days,
  8 h for admins) and is re-sent only when the session is rotated (the admin step-up swaps the
  token and keeps the absolute expiry, D-33); sliding (30 idle days) is server-side and only moves on
  navigations and state-changing requests, so a polling tab cannot keep a session alive; public
  poll endpoints, `/healthz` and `/r/*` never read a session. Cloudflare rule: **bypass cache
  whenever the `__Host-session` cookie is present**, so no response built for a signed-in
  request is ever stored at the edge. The process refuses to start in production unless `HOST`
  is loopback, `ADDRESS_HEADER=CF-Connecting-IP`, `XFF_DEPTH` is unset and `ORIGIN` is the bare
  origin; every `/admin/**` request is gated in `hooks.server.ts` (admin permission, and a fresh
  step-up for anything but GET/HEAD) before route code runs.
- **Admin**: allow-list keyed by `lichess_id` (lowercase), denied if `disabled`; **step-up on
  every admin mutation and on reading finalist evidence** (TOTP only, D-32) ≤ 5 min old, and a
  fresh code in the form of each irreversible prize action; a route's kind (`open` or `evidence`)
  comes from its route id in `server/auth/admin-routes.ts`, unlisted routes are `evidence`;
  enrolment needs a one-time code from the server CLI (`portal admin enrol <lichess_id>`); all
  admin routes live under `/admin/**` (no `/api/admin`, no remote functions) and Cloudflare Access
  covers all of it as an independent second gate that production cannot switch off (D-31); a
  form-action refusal from the hook is SvelteKit's `{type:'error'}` so enhanced forms read it as
  an error; admin sessions 1 h idle / 8 h absolute.
- **Audit log**: written in the same transaction as the mutation, hash chained, update/delete
  forbidden by trigger, head hash mailed or stored off-box daily; `verify-audit` CLI.
- **Sponsors**: body ≤ 1 MB, magic-byte sniffing, decode with `sharp` (`limitInputPixels`,
  `animated:false`, `failOn:'warning'`) in a worker, reject animated and SVG, resize and re-encode (PNG/WebP), strip metadata, store
  as `sha256.ext` (path from the hash only), serve with fixed type, `nosniff`,
  restrictive CSP; links https only, no userinfo, no IP literals, `/r/{id}` redirects only
  to the stored URL; Svelte text rendering only, `{@html}` banned by lint rule.
- **Abuse**: rate limits per IP-hash and per user on auth, join, sponsor click;
  a Lichess account with the age/games eligibility and a per-user rate limit instead of Turnstile (D-34); Cloudflare rate rules on `/auth/*`; secrets only from env/files;
  never log tokens, query strings with codes, raw paths or raw IPs. Rate-limit keys are in-memory HMACs (IPv4 /32, IPv6 /64) under a key that lives for the process; no IP or hash of one is stored.
- **Privacy**: we store Lichess username, public profile fields and results; no email unless
  the owner opts in for finalists (collected from finalists only, at review start); no IP address or IP hash is stored with a session; retention schedule for
  `session_net_hash` and finalist evidence (appeal window, then purged; disclosed in the privacy notice); erasure = anonymise the user row, keep results.

## 8. Operations

- systemd unit for the Node process, `Restart=always`, memory cap; **cloudflared only**:
  `HOST=127.0.0.1`, no public port, `ADDRESS_HEADER=CF-Connecting-IP`; graceful shutdown (stop
  the tick, abort the in-flight stream at the last committed line, `SHUTDOWN_TIMEOUT`, close the DB).
- chrony in slew-only mode (season deadlines are wall-clock, compared by the tick, never timers); all times UTC in the DB,
  user's time zone plus ICT/UTC offset at render time (rules state deadlines in ICT).
- Backups hourly (`VACUUM INTO`), restore drill, off-box copy; the mirror can be rebuilt
  from Lichess (backfill job) except portal-only data (sponsors, audit, trophies, sessions),
  which is why those are what we back up.
- Release by script: build in CI/locally, rsync the build, atomic symlink swap, migrate,
  `systemctl restart`; zero-downtime is not required (sync resumes, pages cached by the edge).
- Observability: structured logs (pino), `/healthz` (DB + lag), Prometheus text endpoint on
  localhost, uptime check from outside.

## 9. Delivery slices (Sonnet implements, Opus advises/reviews)

| #   | Slice                                                                                                                      | Effort | Review                       |
| --- | -------------------------------------------------------------------------------------------------------------------------- | ------ | ---------------------------- |
| S1  | Scaffold: SvelteKit + sui submodule + tooling + i18n + layout/theme + DB/migrations + CI scripts                           | medium | orchestrator                 |
| S2  | `server/lichess` client + `server/sync` engine + mock Lichess server + fixtures                                            | high   | Opus                         |
| S3  | `server/auth`: OAuth PKCE, sessions, roles, admin step-up, rate limits, CSP headers                                        | xhigh  | Opus                         |
| S4  | `server/season`: scoring, lifecycle, eligibility, finalist stats (pure) + property tests                                   | high   | Opus                         |
| S5  | Public UI: home, standings, tournaments, profile, join flow, countdown, sponsors                                           | medium | orchestrator + browser check |
| S6  | Admin console: seasons, participants, tournaments (create on Lichess), review/DQ/finalise, sponsors, sync dashboard, audit | high   | Opus                         |
| S7  | Deploy, backups, runbook, e2e against the mock Lichess, manual mode                                                        | medium | Opus                         |

S1 first. S2 and S4 then run in parallel (disjoint directories) while S3 follows S1.
S5 starts once S4's types are frozen; S6 after S2-S4.

## 10. Fallback and manual mode

- **Ladder** (DECISIONS D-16): (a) organizer token revoked or rate-limited → **manual mode**: the
  admin pastes tournament ids; results are fetched anonymously at a low rate, or an uploaded
  Lichess results export goes through the same zod parser, then the normal mirror, scoring
  and snapshots apply; (b) a second team-leader account is kept ready (token rotated in the
  admin UI); (c) if prize events are disallowed, keep portal and season under neutral names, or
  move play to the archived own platform (months of work).
- A nightly read-only contract test against live Lichess detects API drift early; the mirror
  keeps serving while any rung is active (degraded mode, §4).

## 11. Live ranking path

- `tournament_live` runs every 15 s per running season tournament using the tournament endpoint
  (top standing and `nbPlayers`) and every 60 s using the results stream (`nb` bounded, no `sheet`);
  priority below organizer actions and finalize. Rows are written with `final=0`.
- A debounced `live_projection` step (pure function in `server/season`, running tournaments at their
  current Lichess rank, same scoring rules, flagged provisional) writes a `season_live` cache row
  (JSON, `computed_at`); official `season_standing` is written only from finished results.
- `GET /api/live/standings` serves `season_live` + the official top rows with `Cache-Control: public,
s-maxage=5, stale-while-revalidate=10`; no cookies, no personal data (the signed-in player's own rank
  comes from `/api/me`, `no-store`). Clients poll every 10-15 s while visible. An SSE stream is a possible
  later upgrade, not needed at this scale.
- The live path never blocks the request lane for long: the games export and profile sweeps yield to it.
