# Architecture (portal + arena-server)

The portal (`web/` in this repository, SvelteKit 5, `adapter-node`, SQLite via Drizzle, UI from `sui`) is the
front end and the contest office; `arena-server` (Rust, `crates/` in the same repository)
plays the games, keeps clocks and ratings, and folds the season ladder. Plan:
`docs/portal/PLATFORM-PLAN.md`; decisions D-35 onwards. The wire contract is arena's
`docs/PROTOCOL.md` (§5 sockets and tickets, §6 admin REST, §8 public HTTP). The Lichess design
is archived in `docs/portal/archive/lichess-portal/ARCHITECTURE.md`.

Status markers: **built** (kept from the baseline), **slice N** (planned, PLATFORM-PLAN §H).

## 1. Shape

```
browser ──HTTPS──> Cloudflare ──cloudflared──> portal (127.0.0.1, SvelteKit) ──> SQLite
   │                                              │  /api/v1 (key, loopback, one lane)
   │ /ws (ticket in first frame), /watch, /pub/v1 │
   └──────────────TLS :443──────────────────────> arena-server (play.<domain>) ──> its store
```

- One 6 vCPU VPS in Vietnam or Singapore (D-39). Arena listens on :443 itself at
  `play.<domain>`; the portal on loopback behind cloudflared at `chess.<domain>`; Cloudflare
  Access on `/admin`.
- **Boundary (D-56):** pages and loads never call arena REST. The browser talks to arena only
  over `/ws`, `/watch` and `/pub/v1`. Only `server/sync` and admin actions call `/api/v1`,
  through `server/arena`.
- **Authority:** arena owns games, clocks, ratings and the season fold (arena D-56). The portal
  owns accounts, tickets, contest config, final-stage scoring, fair play, bans, KYC, prizes,
  sponsors and the audit log.

## 2. Repository layout (`web/`)

| Path | What | Status |
|---|---|---|
| `src/lib/server/auth/` | sessions, CSRF, rate limits, roles, admin gate, TOTP step-up; generic OIDC + PKCE, password accounts, email tokens | built; OIDC and passwords slice 1a |
| `src/lib/server/ticket/` | PASETO v4.public signer (`node:crypto` Ed25519) and `/api/play/ticket` | slice 1b |
| `src/lib/server/arena/` | typed REST client, zod schemas, one request lane, key from a file | slice 1c/2 |
| `src/lib/server/sync/` | scheduler, outbox, jobs: feed cursor, standings mirror, ban reconciler; health | shell built; jobs slice 2-5 |
| `src/lib/server/season/` | pure: lifecycle, eligibility filter, round robin, final tie-breaks, podium, finalist statistics | lifecycle built; rest slices 4-6 |
| `src/lib/server/fairplay/` | reports, review queue, ban workflow, engine-report import | slice 5 |
| `src/lib/server/sponsors/`, `seasons/`, `http/`, `db/` | as built | built |
| `src/lib/features/board/` | board, socket client and game logic (no `$app` imports, embeddable) | slice 1c |
| `src/lib/i18n/locales/{vi,en}.ts` | every user-facing string | built |
| `src/routes/` | pages (PLATFORM-PLAN §B), `/admin/**`, `/api/*` | partly built |

To delete with the code (slice 0 follow-ups in `web/`): `server/lichess`, `server/organizer`,
`organizer_token`, `team_member`, `rating_history_snapshot`, `season/bands.ts`, the points table
of `season/scoring.ts`, the mock Lichess e2e.

## 3. Data model (SQLite, Drizzle; snake_case; times UTC ms)

- `user`: integer id, never reused, `1..=2^53-1` (the ticket `sub`); display name (NFC, Latin
  script only, unique by its Latin skeleton `name_key` so look-alikes collide), role, rules
  version accepted, age declaration, under 18 the guardian's name and email and their consent
  (time and text version, given from an emailed link), status. `identity(provider, subject)` with
  provider `google` or `password` (a verified email belongs to one account only, D-58);
  `password_hash` (scrypt, parameters stored); `email_token` (purpose, hash, expiry, used);
  `session.reauth_at` (password entered again, needed to link Google). Slice 1a.
- Kept: `session`, `admin_totp`, `audit_log` (hash chained), `outbox`, `sync_job`,
  `sync_state`, `sync_run`, `rules_version`, `appeal`, `announcement`, `trophy`, `podium_watch`,
  `flag_report`, `evidence_snapshot`, `session_net_hash`, sponsor tables.
- `contest` (replaces `tournament*`): season id at arena, sessions, time control, void windows,
  exclusion list, phase, frozen standings hash. `fixture`: final pairings, colours, result
  link. `game`: mirror of archived arena games with moves, clocks, `seq`. `season_standing`:
  mirror of arena standings with `updated_ms`, `final`. `ban`: user, until, reason, audit id.
  `kyc`, `payout`: slice 7, documents encrypted.

## 4. Sync engine (`server/sync`, `server/arena`; skill `arena-sync`)

- **Lane:** one serialised request lane over `/api/v1` with `Authorization: Bearer <key>` (key
  from a file), per-call timeout, `429` pause and jittered retries on `503`; every response
  parsed with zod; a bad item is counted, never crashes the job.
- **Feed cursor:** `GET /api/v1/feed?after_seq=` in commit order; each page and the new
  `feed_seq` are written in one transaction, so jobs are idempotent by `seq` and resumable.
  Moves and clocks from `GET /api/v1/games/{id}`.
- **Standings mirror:** `GET /api/v1/seasons/{id}/standings` replaces the season's rows in one
  transaction; `503 warming` keeps the old rows.
- **Ban reconciler:** bans are portal rows (audited in the same transaction); an outbox item
  calls `POST /api/v1/revoke`; every 30 s all active bans are pushed again because arena's deny
  list is in memory.
- **Health:** `sync_run` per run; lag per job; stale banner at 3x cadence; the portal serves
  the mirror when arena is down.
- Scheduler: a 1 s tick compares `Date.now()` with persisted deadlines (D-20); process lock by
  `flock` and the outbox (D-24). **Built.**

## 5. Season engine (pure, `server/season`; skill `season-scoring`)

- The qualifier rating is **not** computed here: it is arena-core's fold, mirrored (D-54).
  At freeze the portal stores a hash of the mirrored final standings.
- Pure functions (no I/O, no clock): final eligibility filter (D-43) over mirrored standings
  plus portal facts (rules, flags, KYC); Berger round-robin pairings; final scores,
  head-to-head, Sonneborn-Berger, wins, playoff need, shared places and prize split; podium;
  finalist move-time statistics.
- Lifecycle: allowed transitions with guards, applied as compare-and-set in one transaction.
  **Built.**
- Property tests (fast-check) and an independent recomputation test, including after a
  disqualification.

## 6. Frontend

- Locale in the path: Vietnamese at the root, English under `/en` (D-25). Anonymous HTML never
  sets a cookie; personal bits load from `/api/me`.
- Routes (PLATFORM-PLAN §B): `/`, `/play`, `/c#<token>`, `/game/[id]`, `/watch`,
  `/players/[name]`, `/leaderboard/[perf]`, `/standings`, `/contest`, `/final`, `/rules`,
  `/appeal`, `/me`, `/admin/**`.
- Board (D-38): own Svelte component with sui; `chess.js` (pinned) for legality and SAN; pieces
  from arena's viewer; pointer events; socket per PROTOCOL §5.5-5.6; clocks from the
  `hello.ts`/`n.ts` offset on `performance.now()`; no `$app` imports. Slice 1c.
- Public live data in the browser comes from arena `/pub/v1` (CORS `*`, cached in memory there);
  contest data from portal loads over the mirror.
- CSP `connect-src` holds the arena host; arena's Origin allow list holds the portal origin.
- Countdowns use the server offset and the monotonic clock (`/api/time`). **Built.**

## 7. Security

- **Sign-in:** generic OIDC with PKCE S256 for Google; `state`, nonce and verifier in a
  `__Host-` cookie (10 min, single use); exact redirect URI; same-origin return paths only;
  `code`/`state` scrubbed from logs; the Google token is used to read the identity and not
  kept. Passwords: scrypt with a per-user salt, never logged, rate limited per account and per
  IP-hash; email tokens single use, short lived, hashed at rest (D-55). Slice 1a.
- **Tickets (D-53):** `POST /api/play/ticket` with session + CSRF, `no-store`, about 6 a minute
  per user, refused for banned users and users who have not accepted the rules; 30 s PASETO
  v4.public, `aud` `arena-ws`, single-use `jti`, `kid` in the footer; tested against the
  official vectors and against arena's verifier. The ticket travels in the first WS frame,
  never in a URL or a log. Signing key from a file, never in a backup. Slice 1b.
- **Sessions** (built): opaque 256-bit, hashed in DB, `__Host-` cookie `SameSite=Lax`, our own
  Origin check on every state-changing request, strict CSP (no inline script,
  `frame-ancestors 'none'`), HSTS, nosniff; hard lifetime 90 days (8 h for admins), rotation
  on step-up (D-33); Cloudflare bypasses cache when the session cookie is present; production
  refuses to start unless `HOST` is loopback and `ADDRESS_HEADER=CF-Connecting-IP`.
- **Admin** (built): every `/admin/**` request gated in `hooks.server.ts`; TOTP step-up <= 5 min
  on every mutation and on reading evidence, a fresh code for each irreversible prize action
  (D-32); Cloudflare Access that production cannot switch off (D-31).
- **Audit log** (built): same transaction as the mutation, hash chained, update/delete forbidden
  by trigger, head hash stored off-box daily.
- **Sponsors** (built): body <= 1 MB, magic-byte sniffing, decode with `sharp` in a worker
  (`limitInputPixels`, no animation, `failOn:'warning'`), SVG and animated rejected,
  re-encoded, metadata stripped, stored as `sha256.ext`, served with fixed type and `nosniff`;
  links https only, no userinfo, no IP literals; `/r/{id}` redirects only to the stored URL;
  `{@html}` banned by lint.
- **Secrets and logs:** no secret, token, ticket, session id, password, OAuth code or raw IP in
  logs, URLs or the client bundle. Rate-limit keys are in-memory HMACs.
- **Privacy:** display name, identities, email (password accounts and Google), results; KYC
  documents only for prize winners, encrypted, deleted after retention; privacy notice in vi and
  en (Decree 13/2023); erasure anonymises the user and keeps results, and in the same transaction queues a purge of
  the `player:<key>` tag and the `game:<id>` tags of every mirrored game of that user (batches of
  30), since replay pages and PGNs are edge-cached for a day with names in them.

## 8. Operations

- systemd units for the portal and arena; portal behind cloudflared only (D-21, D-39);
  graceful shutdown of both; chrony slew-only.
- Backups: hourly `VACUUM INTO` of the portal DB plus arena's own store backup; restore drill
  for both; off-box copies.
- Release by script, by the owner; a graceful arena deploy during live games loses nothing
  (arena drain and resume).
- Observability: structured logs, `/healthz`, Prometheus text on localhost; alerting through a
  chat webhook and an external uptime ping (D-51).
- Capacity claims are measured and recorded in `docs/portal/CAPACITY.md`.

## 9. Slices

As PLATFORM-PLAN §H: 0 doc pivot (this), 1a accounts, 1b tickets, 1c arena client and board,
1d arena fixes, 2 feed mirror and profiles, 3 arena season rules and persisted bans, 4 contest,
5 fair play, 6 fixtures and final, 7 KYC and podium, 8 production and dry run. Risky slices run
advise (Opus) -> implement (Sonnet) -> review (Opus).

## 10. Testing

- Unit tests (Vitest) with fake timers; zod fixtures for every arena response.
- Property tests (fast-check) for `server/season`.
- E2E (Playwright) against the real arena binary started with `--dev-memory-journal` (it has
  no REST API, so REST-dependent flows use recorded fixtures).
- Ticket signer tested against the PASETO v4 official vectors and an arena fixture verifier.
