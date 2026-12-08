# Launch checklist

The owner's actions, in order. Each item says **who** does it, **what** exactly, and **how to
verify** it. Do not skip ahead: later items depend on earlier replies and on staging results.
Operations detail is in `docs/portal/RUNBOOK.md`; open Lichess questions are in `docs/portal/archive/lichess-portal/LICHESS.md`.
Tick an item only when its verification is written down (date, what you saw).

## A. Required code before launch (found while writing the deploy)

These are gaps in the code, not in the procedure. They block launch until built (or knowingly accepted by the owner).

1. **`portal organizer set-token | status | revoke` (built, `web/src/lib/server/organizer/token-admin.ts`).** Owner steps in `RUNBOOK.md` section 3. Behaviour to verify on staging:
    - `arena portal organizer set-token < token-file` (or `--prompt`): the token is read from **stdin only** (an argument or `ORGANIZER_TOKEN`/`LICHESS_TOKEN`/`LICHESS_API_TOKEN` in the environment is refused; a bare terminal is refused without `--prompt`; shape `lip_...`).
    - It calls Lichess `POST /api/token/test` (10 s timeout, no redirects) and **requires** the scopes `tournament:write` and `team:lead`; `team:read` and `msg:write` are accepted, any other scope (for example `email:read`) is stored with a warning. It refuses a token of another account than `LICHESS_ORGANIZER_ID`, an expired token, a closed or flagged account (`GET /api/user/{id}`), and an account that does not lead `LICHESS_TEAM_ID` (`GET /api/team/{id}`).
    - Same guards as the admin commands (not root, the user that owns the database, the database must exist, works while the server runs). Needs `ORGANIZER_TOKEN_KEY`.
    - One immediate transaction: every existing `organizer_token` row is replaced by the new sealed row (AES-GCM, AAD bound to the Lichess id) and a hash-chained audit row `organizer.token.set` (id, scopes, expiry, rows replaced; never the token) is appended. Stdout shows only the id, scopes and expiry. The running server reads the row on every use: no restart.
    - `status [--online]`: id, scopes, age, expiry (warning under 30 days), `decrypts with the current key: ok|failed`; `--online` also asks Lichess. `revoke [--also-lichess]`: deletes the row, audit row `organizer.token.revoke`, prints where to revoke the token at lichess.org; `--also-lichess` revokes it with `DELETE /api/token` using the stored token.
    - Tests: `web/tests/organizer-token/`.
2. **`scripts/ops/gc.ts` runs under bun, not node**, because `server/sponsors/media.ts` uses a TypeScript parameter property (`constructor(readonly code: ...)` in `MediaError`) that Node's type stripping rejects (Node 26 has no transform flag). Rewriting that one class with an explicit field lets the unit use `/usr/bin/node` and drops the bun dependency of the GC timer.
3. **Turnstile: decided, not in v1** (`DECISIONS.md` D-34). Registration requires a Lichess account that passes the age/games eligibility, accepted rules and a per-user rate limit; Cloudflare rate rules protect `/auth/*`.
4. **Manual mode (D-16 rung a)** is not built (`RUNBOOK.md` section 10). Decide: accept the "second leader and a new token" path for season 1, or build the admin form first.
5. `SESSION_IP_SALT` is gone from `web/.env.example` (no code read it).

## B. Owner actions, in order

### 1. Lichess terms and the event email (owner; blocks everything else)

- **What**: read `lichess.org/terms-of-service` and `/faq` on prize and sponsored events, commercial use of the API, and use of the Lichess name and logo (`LICHESS.md` items 1). Email Lichess a description of the event: prizes, sponsors, that the portal uses the API with a dedicated organizer account, the team, the expected size.
- **Verify**: a **written reply** is saved (PDF or e-mail export) next to the Rules; its conditions are copied into section 9 of the Rules draft and into the sponsor contracts. No reply means no launch; a "no" triggers the fallback ladder (D-16).

### 2. Dedicated organizer account and team (owner)

- **What**: `RUNBOOK.md` section 3: new Lichess account used for nothing else, 2FA, the team with join policy "by request", a second leader, the `lip_` token with scopes `tournament:write`, `team:read`, `team:lead`.
- **Verify**: logging in as the organizer shows the team with join policy by request; the second leader sees the team admin page; the token's expiry date is in the calendar; the account name and team id are in the password manager.

### 3. Domain, Cloudflare, tunnel, Access (owner)

- **What**: `RUNBOOK.md` section 1 steps 1-2 and section 2, every box.
- **Verify** (from a machine that is not the server):
    - `curl -sI https://<site>/healthz` is 200 through Cloudflare; `nmap -Pn -p 80,443,3000 <server ip>` shows nothing open (only SSH answers).
    - `curl -sI -H 'Host: <site>' http://<server ip>:3000/` does not connect.
    - **Admin gate matrix**: for each of `/admin`, `/admin/`, `/ADMIN`, `/%61dmin`, `/admin%2F`, `//admin`, `/admin/../admin`, `/admin/sync` the unauthenticated answer is an Access login redirect or a 403/404, never an admin page and never 200 with admin content.
    - A request with `Cookie: __Host-session=x` to `/` returns `cf-cache-status: BYPASS` or `DYNAMIC`; the same URL without the cookie returns `HIT` on the second request; `/api/me` is never `HIT`; `/api/live/standings` is `HIT` within 5 s of the first request; `/media/sponsors/<hash>.png` has a one-year `cache-control`.
    - 25 quick requests to `/auth/login` are rate limited.

### 4. Secrets and the env file (owner, on the server)

- **What**: generate, one command per secret, each stored in the password manager before it goes on the server:
    ```bash
    openssl rand -base64 32     # ORGANIZER_TOKEN_KEY
    openssl rand -base64 32     # ADMIN_SECRET_KEY (different)
    ```
    Fill `/etc/chess-arena/env` from `deploy/portal/env.production.example`; mode `0640 root:chess-arena`.
- **Verify**: `ls -l /etc/chess-arena/env` shows `-rw-r----- root chess-arena`; `systemctl start chess-arena` after the first release does not print `refusing to start`; no secret appears in `git status`, the shell history (`HISTCONTROL=ignorespace` or edit with `sudo -e`) or the journal; the two keys exist **only** in the password manager and the env file, not in any snapshot (`grep -r "<first 8 chars of key>" /var/backups/chess-arena` finds nothing).

### 5. Required code (section A) merged and released (owner decides, implementors build)

- **Verify**: `arena portal organizer set-token ...` stores the token; `/admin/sync` shows the organizer token `valid`; the restore drill (item 9) still works after it.

### 6. Official Rules (owner and a lawyer)

- **What**: `docs/portal/OFFICIAL-RULES-DRAFT.md`, all ten sections, reviewed by a lawyer (prizes, age, identity verification, taxes, promotion law in Vietnam, alt accounts, appeals, privacy). Publish **version v1** in Vietnamese and English through `/admin/rules`; the Vietnamese text is authoritative.
- **Verify**: `/rules` and `/en/rules` show v1; every `[bracketed]` placeholder of the draft is gone; the lawyer's sign-off is saved; the sign-in page asks for acceptance of v1 and the accepted version is stored.

### 7. Sponsors (owner)

- **What**: enter each sponsor in `/admin/sponsors` (logo raster only, https link, no IP literals).
- **Verify**: logos appear on the home page, `/r/<id>` redirects only to the stored URL, a logo with `.svg` or animation is refused, the sponsor contract matches what is displayed, and the footer says the event is independent of Lichess.

### 8. Season created with the schedule planner (owner)

- **What**: on **staging first**, then production: `/admin/seasons/new`, points table, best N, K, minimum field, swiss multiplier, weekly cap, review hold, registration mode; schedule through the planner (the 12-per-day creation quota is shown).
- **Verify**: the countdown shows the right time in the visitor's time zone and ICT; `/api/season/status` agrees; the planned tournaments exist on Lichess with the `[sa:...]` marker and the team condition.

### 9. Staging DRY RUN against REAL Lichess (owner and one helper; the main risk control)

Use a **staging** server of the same shape (own domain or sub-domain, own Access app, `SYNC_ENABLED=true`), a **test team** and the real Lichess. Never against the production team.

1. Install, release, restore drill (`RUNBOOK.md` section 7): take a snapshot, restore it, verify the audit chain, start.
2. Create a test arena **through the portal** (a few minutes long). Join it with a second Lichess test account that has been approved into the test team. Play a few games.
3. Verify the **sync mirror**: tournament appears within a minute of creation; `/tournaments/<id>` shows the live ranking within about 30 s; after it finishes the results are `final`, the standings recompute, a re-sync at +10 min changes nothing.
4. Verify **live standings**: `/api/live/standings` moves while the arena runs and is `provisional`.
5. **Finalise** a throwaway season with the test arena: review screen, the 7-day hold shortened for the test, a fresh TOTP code, trophies written; a second finalise returns 409 `already_final`.
6. Record the answers to the assumptions that `docs/portal/archive/lichess-portal/LICHESS.md` lists as **unverified**; write each into LICHESS.md with the date:
    - [ ] **rating-history** shape (one point per day; the peak snapshot works with real data; swiss caps come from the portal's creation intent);
    - [ ] **sheet** and results fields the sync depends on exist as parsed (zod failures counted on `/admin/sync` must be 0);
    - [ ] **allow-list size limit** (item 4): create an arena with `conditions.allowList` of 50, 200, 1 000 names and see where Lichess refuses;
    - [ ] **arena `startDate` format** the API accepts (milliseconds vs ISO) and what the portal sends;
    - [ ] **`createdBy` filter**: `GET /api/team/{id}/arena` returns the organizer as `createdBy` so portal-created tournaments are recognised (D-17), and a hand-made one by the second leader is shown but scores 0;
    - [ ] `maxRating` semantics (item 5), `email:read` verification (item 3), retroactive results after a closed cheater (item 2: watch it over the weeks of the test season);
    - [ ] whether the organizer token with only the three scopes can accept join requests and create swiss events.
7. Revoke the test account's token and confirm the degraded-mode behaviour of `RUNBOOK.md` section 10 (what keeps syncing, what stops).

- **Verify**: the dated answers are in `docs/portal/archive/lichess-portal/LICHESS.md`; any difference from the assumptions is a code or rules change **before** go-live.

### 10. Load and soak (owner and an implementor)

- **What**: `docs/portal/CAPACITY.md` holds only what was **measured**. It currently has the unit-level numbers of `bun run test:perf` and says what has not been measured. Before launch, on the staging server: a real HTTP load test (home page and `/api/live/standings` through the tunnel, cache warm and cold, to the 1 000-visitor target of ARCHITECTURE §1), a 24-hour soak with sync enabled against the test team (memory of the process, event-loop lag, database and WAL size, backup duration at the real database size), and the effect of a restart during a running arena.
- **Verify**: the numbers, the date, the machine and the command are written in `docs/portal/CAPACITY.md`; `MemoryHigh`/`MemoryMax` in `chess-arena.service` are re-set from the measured memory.

### 11. Legal, privacy, accessibility (owner)

- **What**: a privacy notice that matches ARCHITECTURE §7 (what is stored: Lichess username, public profile fields, results; no IP stored; retention of evidence; erasure = anonymise) in both languages; a cookie statement (one session cookie after sign-in; anonymous pages set none); contact address; the independent-event footer. Accessibility pass: keyboard-only walk of join, standings, the live board, the admin step-up; screen reader on the countdown and tables; contrast in both themes; `bun run test:e2e` includes the axe checks, read its output.
- **Verify**: the notice is published and linked from the footer and the sign-in page; the walkthrough notes are saved; no axe violations of serious or critical level.

### 12. Rollback plan and rehearsal (owner)

- **What**: write down who decides, who runs `release.sh`, where the previous release and the pre-migration snapshot are; rehearse a manual rollback and a restore on staging (`RUNBOOK.md` sections 6-7); the expand/contract rule is understood by everyone who writes a migration.
- **Verify**: the rehearsal is dated; the time to restore is known; the second team leader and the second admin can reach the server and Cloudflare.

### 13. Backups and monitoring live (owner)

- **Verify**: `systemctl list-timers 'chess-arena-*'` shows all three timers; a snapshot appears hourly; `arena audit head` wrote a file and it is **also off the server**; with `RCLONE_REMOTE` set an upload is visible in the bucket; an external uptime check on `/healthz` alerts you by message; you have received one test alert.

## C. Go / no-go gates

Go only when **every** line is true; otherwise it is a no-go and the date moves.

- [ ] Written reply from Lichess (item 1) and it permits the event as described.
- [ ] Official Rules v1 reviewed by a lawyer and published (item 6); privacy notice published (item 11).
- [ ] Section A items 1 is built and released; items 2-5 each built or **explicitly accepted** by the owner in writing.
- [ ] The staging dry run (item 9) passed end to end on real Lichess, the unverified assumptions are answered, and every difference is fixed.
- [ ] Release gates are green on the exact commit: `format:check`, `lint`, `check`, `test`, `build`, `test:e2e`, and `security.yml` (gitleaks) has no finding.
- [ ] The admin gate matrix (item 3) has no admin page reachable; both secrets exist only in the password manager and the env file; `ADMIN_ACCESS_GATE_OFF_UNTIL` is unset.
- [ ] A restore from a real snapshot was done on staging in the last 30 days and `arena audit verify --anchor` passed.
- [ ] Capacity numbers (item 10) meet the target or the owner accepts the measured limit.
- [ ] Two admins are enrolled with working authenticators; the second team leader and a second person with server access exist.
- [ ] The organizer token expiry and the Cloudflare token expiry are in the calendar.
- [ ] A named person is on call for the first week and knows `RUNBOOK.md` section 9.
