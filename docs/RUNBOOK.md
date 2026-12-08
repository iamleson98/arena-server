# Runbook

How to install, run, release, back up and recover the Chess Arena portal in production.
Design background: `docs/ARCHITECTURE.md` §7-§8, §10; decisions `docs/DECISIONS.md` (D-02, D-13,
D-16, D-21, D-22, D-24, D-30..D-33). Before the season goes live walk through
`docs/LAUNCH-CHECKLIST.md`.

Everything that changes production is run **by the owner, by hand**. Nothing in this repository
deploys by itself, and no file in it holds a secret: templates carry `REPLACE-...` placeholders.

## 0. The shape in one screen

| Thing            | Where                                                                                                                                         |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| Server           | one OVH VPS (Debian 12 / Ubuntu 24.04), no public port except SSH (cloudflared dials out)                                                     |
| Process          | `chess-arena.service`: `node build`, user `chess-arena`, `HOST=127.0.0.1`                                                                     |
| Code             | `/srv/chess-arena/releases/<UTC time>-<commit>`; `/srv/chess-arena/current` is a symlink; root-owned, read-only for the service               |
| Data             | `/var/lib/chess-arena/` (`arena.db` + `-wal`/`-shm`, `media/sponsors/`, `sync.lock.db`), `0700 chess-arena`; the only path the unit may write |
| Secrets          | `/etc/chess-arena/env`, `0640 root:chess-arena`. **Never** in git, a ticket, a chat or a backup                                               |
| Backups          | `/var/backups/chess-arena/` (hourly snapshots, sponsor-logo mirror, `audit-head/`), optional rclone copy off the box                          |
| Tunnel           | `cloudflared` (apt package, its own service) to `http://127.0.0.1:3000`                                                                       |
| Operator command | `arena` (`/usr/local/bin/arena`): runs as the service user with the env file loaded; `arena` alone prints its commands                        |
| Timers           | `chess-arena-backup.timer` (hourly), `chess-arena-gc.timer` (03:30 UTC), `chess-arena-audit-head.timer` (04:00 UTC)                           |

Files in this repository: `deploy/systemd/*`, `deploy/cloudflared/config.example.yml`,
`deploy/env.production.example`, `deploy/scripts/{install-server,release,restore,arena}.sh`,
`web/scripts/ops/*.ts`.

The ordering rule for the keys: `ORGANIZER_TOKEN_KEY` and `ADMIN_SECRET_KEY` are **not backed up with
the database**. A copy of the database alone must not yield a sealed organizer token or a TOTP
secret (D-22, D-32). Keep both in the owner's password manager; losing `ORGANIZER_TOKEN_KEY` means
issuing a new organizer token, losing `ADMIN_SECRET_KEY` means re-enrolling every admin
(`arena portal admin reset <id>`, then enrol). Neither loses season data.

## 1. First install

You need: the domain on Cloudflare, the server with SSH key access and a sudo user, and a
workstation with `git`, `bun`, `node`, `ssh`, and Playwright's chromium (`cd web && bunx playwright
install chromium`, needed by the release's e2e gate).

1. **Server base.** From your workstation:
    ```bash
    scp -r deploy admin@SERVER:
    ssh admin@SERVER sudo ./deploy/scripts/install-server.sh            # packages, node, bun, cloudflared, user, units, chrony, fail2ban
    ssh admin@SERVER sudo ./deploy/scripts/install-server.sh --check    # read-only report
    ```
    Add `--enable-firewall` once you are sure of the SSH port (it prints the port and asks), `--with-rclone` for
    off-box backups, `--with-build-tools` only if a release's `bun install` has to compile `better-sqlite3`
    or `sharp`. SSH hardening is yours; the script prints the three `sshd` lines and never edits `sshd`.
    The script is idempotent: run it again after any change.
2. **Cloudflare** (section 2) up to and including the tunnel and the Access application. The
   Access `AUD` tag and team domain go into the env file.
3. **Lichess** (section 3): organizer account, team, OAuth client id, token.
4. **Env file.** `sudo -e /etc/chess-arena/env` (the installer wrote the template there, mode 0640
   root:chess-arena). Generate each secret separately:
    ```bash
    openssl rand -base64 32        # ORGANIZER_TOKEN_KEY
    openssl rand -base64 32        # ADMIN_SECRET_KEY (a different value)
    ```
    Every variable is explained in `deploy/env.production.example`. The process **refuses to start** unless
    `HOST` is loopback, `ADDRESS_HEADER=CF-Connecting-IP`, `XFF_DEPTH` is unset, `ORIGIN` is the bare
    origin, `LICHESS_CLIENT_ID`/`ADMIN_LICHESS_IDS` are valid, `ADMIN_SECRET_KEY` is a 32-byte key,
    `ADMIN_STEPUP_MINUTES` is 1-5 and `ACCESS_AUD`/`ACCESS_TEAM_DOMAIN` are set. Leave
    `SYNC_ENABLED=false` for the first start.
5. **Tunnel config**: copy `deploy/cloudflared/config.example.yml` to `/etc/cloudflared/config.yml`, fill
   the tunnel id and hostname, `sudo cloudflared service install`, `systemctl enable --now cloudflared`.
6. **First release** from the workstation (section 6). It creates the database, runs the migrations,
   starts the service and checks it.
7. **First admin** (section 4), then turn `SYNC_ENABLED=true` once the organizer token is in place
   (`sudo systemctl restart chess-arena`).

## 2. Cloudflare checklist

Do these in the dashboard (or with your own tooling); tick each one and write the date in your notes.

**DNS and tunnel**

- [ ] The zone is on Cloudflare; the site hostname (for example `arena.example.org`) is a proxied (orange cloud) CNAME to `<tunnel-id>.cfargotunnel.com`, created with `cloudflared tunnel route dns chess-arena arena.example.org`.
- [ ] The tunnel's ingress has exactly one hostname plus the `http_status:404` catch-all (`deploy/cloudflared/config.example.yml`). No other hostname points at the tunnel.
- [ ] The server has **no** inbound rule except SSH (`ufw status`, and OVH's edge firewall if used). Test from outside: the server's IP answers nothing on 80/443/3000.

**TLS**

- [ ] SSL/TLS mode: Full (strict). Always Use HTTPS on. Minimum TLS 1.2. Automatic HTTPS Rewrites on.
- [ ] HSTS: the app already sends `Strict-Transport-Security: max-age=63072000; includeSubDomains`. Leave Cloudflare's own HSTS setting off (one source). `includeSubDomains` means every subdomain of the zone must serve HTTPS before launch.
- [ ] Rules > Settings: "Normalize incoming URLs" on and "Normalize URLs to origin" on (so `/%61dmin` is decoded the same way at the edge and at the app).

**Access on `/admin`** (D-13, D-31)

- [ ] Zero Trust > Access > Applications: a self-hosted application on the site hostname with path `admin*` (this also covers `/admin/...`), policy Allow = the named admins' emails only, session duration 8 hours or less, identity provider of your choice (one-time PIN is enough).
- [ ] Copy the application's **AUD tag** to `ACCESS_AUD` and the team domain (`team.cloudflareaccess.com`) to `ACCESS_TEAM_DOMAIN`. Optionally pin each admin: `ADMIN_ACCESS_EMAILS=lichessid=email`.
- Why path coverage is not the only barrier: the portal itself refuses every `/admin/**` request that does not carry a valid `Cf-Access-Jwt-Assertion` (hook in `hooks.server.ts`, production cannot switch this off), and SvelteKit matches the decoded path. A path spelling that Access misses reaches the app and is refused there. **Verify** with the matrix in `docs/LAUNCH-CHECKLIST.md` ("Admin gate"): `/admin`, `/admin/`, `/ADMIN`, `/%61dmin`, `/admin%2F`, `//admin`, `/admin/../admin`, each must give an Access login redirect or a 403/404 from the app, never an admin page.

**Cache rules** (Caching > Cache Rules; later rules override earlier ones, so keep this order)

1. [ ] Whole hostname: _Eligible for cache_, Edge TTL "Use cache-control header if present, bypass cache if not". (The app marks anonymous public HTML `public, s-maxage=30, stale-while-revalidate=120` and everything else `no-store`.)
2. [ ] `/_app/immutable/*` and `/media/sponsors/*`: Eligible, Edge TTL 1 year, Browser TTL 1 year (content-hashed names).
3. [ ] `starts_with(path, "/api/")` and not (`path eq "/api/live/standings"` or `path eq "/api/sponsors"`): **Bypass cache**. The two exceptions stay cacheable by their own `s-maxage` (5 s and 60 s).
4. [ ] `starts_with(path, "/r/")`: Bypass cache (sponsor click counter).
5. [ ] Also bypass `/admin*`, `/auth/*`, `/healthz` (they are `no-store` anyway; this is belt and braces).
6. [ ] **Last rule**: `http.cookie contains "__Host-session"`: Bypass cache. No response built for a signed-in request may be stored at the edge. Test: a request with that cookie must show `cf-cache-status: BYPASS` (or `DYNAMIC`).

- "Page Rules" are not used.

**Security**

- [ ] WAF: Cloudflare Managed Ruleset on (deploy mode, default actions); OWASP core ruleset on at the default paranoia level.
- [ ] Rate limiting rule: `starts_with(http.request.uri.path, "/auth/")`, 20 requests per 10 seconds per IP, block for 10 minutes. (The portal rate-limits sign-in as well; this is the outer layer.)
- [ ] Bot Fight Mode on is fine; do not challenge `/api/*` or `/healthz` (the countdown and the live board poll them).
- [ ] No Turnstile in v1 (`docs/DECISIONS.md` D-34): the brakes are the rate rule above, the eligibility and accepted-rules checks and the per-user rate limit on join. Confirm the join limit in the staging dry run.

**Purge token** (for the cache purge after a season transition and `release.sh --purge-edge`)

- [ ] API Tokens > Create custom token: permission **Zone > Cache Purge > Purge** only, resource = this zone only, no IP-less wildcard, an expiry date you will remember. Put it in `CLOUDFLARE_API_TOKEN` (server env) and the zone id in `CLOUDFLARE_ZONE_ID`. Unset, the app logs one warning and pages age out within 30 seconds anyway.

## 3. Lichess side (owner, once)

1. **Read the terms and send the event email first** (`docs/LICHESS.md` open items 1 and 6): do not build on a reply you do not have.
2. **Dedicated organizer account** (D-22): a new Lichess account used for nothing else (not your personal account), with its own e-mail and 2FA. It must be a normal (non-bot) account that is allowed to create a team. Record its username (lowercase) in your password manager.
3. **Team**: create the season team with that account as leader. Join policy **by request** (so only approved players enter: `docs/DECISIONS.md` D-29), a description pointing at the site and the Official Rules. Copy the team id from the URL into `LICHESS_TEAM_ID`.
4. **A second team-leader account** kept ready (D-16 rung b): add a trusted person as an additional leader of the team.
5. **OAuth client id** for player sign-in: Lichess has no app registration for public PKCE clients. Choose any unique string (for example `chess-arena-<your-domain>`) and put it in `LICHESS_CLIENT_ID`. The redirect URI is `ORIGIN` + `/auth/callback`. Players ask for **no scopes**.
6. **Organizer token**: logged in as the organizer account, create a personal API token with these scopes ticked: `tournament:write`, `team:lead` (both required), and `team:read` (reads the join requests). `msg:write` is accepted because announcements use pm-all; tick it only if you use announcements. **Tick nothing else** (not `email:read`, not `team:write`): `set-token` refuses a token without the two required scopes and warns about any other. Prefilled form: `https://lichess.org/account/oauth/token/create?scopes[]=tournament:write&scopes[]=team:lead&scopes[]=team:read&description=Chess+Arena+organizer`. Lichess tokens last about a year and cannot be refreshed: write the expiry date in the calendar (`set-token` prints it). The token goes into the database **sealed with `ORGANIZER_TOKEN_KEY`**; it never goes into the env file, git or a chat.
7. **User-Agent**: `LICHESS_USER_AGENT="chess-arena/1.0 (https://your-domain; contact-email)"`. Lichess may use that address to reach you.

**Storing the organizer token.** Set `LICHESS_ORGANIZER_ID` (the organizer's lowercase Lichess id), `LICHESS_TEAM_ID` and `ORGANIZER_TOKEN_KEY` in `/etc/chess-arena/env`, then on the server:

```bash
arena portal organizer set-token --prompt      # paste the token; nothing is echoed
arena portal organizer set-token < /path/to/token-file   # or from a file, then delete the file
arena portal organizer status --online         # id, scopes, expiry, decrypts: ok, lichess: valid
```

The token is read from stdin only: never an argument, never an environment variable, so it is not in the shell history or `ps`. `set-token` asks Lichess (`POST /api/token/test`) who owns the token and which scopes it has, and refuses: a token without `tournament:write` or `team:lead`, one that belongs to another account than `LICHESS_ORGANIZER_ID`, an expired one, a closed or flagged account, or an account that is not a leader of `LICHESS_TEAM_ID`. Extra scopes are stored with a warning. It replaces the previous row and appends an audit row without the token; the server picks the new token up on its next request, no restart. `/admin/sync` shows the token `valid`.

`arena portal organizer revoke [--also-lichess]` deletes the stored token (and with the flag also revokes it at Lichess using the token itself); without the flag, delete the entry at `https://lichess.org/account/oauth/token` as the organizer. `status` exits 1 when the token is missing, expired, undecryptable or (with `--online`) rejected by Lichess.

## 4. Admin: enrol and first season

1. The admin signs in once at `https://<site>/auth/login` with their Lichess account (an id in `ADMIN_LICHESS_IDS`), and passes Cloudflare Access.
2. On the server, as any sudo user:
    ```bash
    arena portal admin enrol <lichess_id>      # prints a one-time code, valid 15 minutes, single use
    ```
    The admin opens `/admin/enrol` signed in, enters the code, adds the shown secret to an authenticator app, types the first code. `arena portal admin status` lists who is enrolled, locked or pending.
3. Lost authenticator or lockout (5 wrong codes lock 15 minutes, the 3rd lockout in 24 h locks until a reset): `arena portal admin reset <id>`, then enrol again. A reset also signs that admin out everywhere. Every outcome is in the audit log.
4. **First season**: `/admin/seasons/new` (name, time controls, schedule planner, points table, eligibility, review hold). Publish the Official Rules version first (`/admin/rules`). Create the season tournaments from the console; only tournaments created by the portal count (D-17).

## 5. Daily operations

Morning check (2 minutes), from anywhere:

```bash
curl -s https://<site>/healthz                       # {"status":"ok","now":...}
curl -s https://<site>/api/season/status             # season state + sync state (stale, lane pause)
ssh admin@SERVER arena status                        # service, release, health, timers
```

Then `/admin/sync` (the sync dashboard) and `/admin` (dashboard).

What the sync dashboard means:

- **Stale**: a job's last success is older than 3 x its cadence (`team_members` 2 min, `tournaments_discover` 1 min, `tournament_live` 30 s while running, ...). Public pages then show "updated N min ago" and a stale banner; nothing breaks. One stale job is usually a Lichess hiccup; all stale means the lane is paused or the process is down.
- **Lane paused until T**: Lichess answered 429; the lane waits 60 s, doubling to 15 min. Do nothing, do not restart repeatedly (a restart restores the saved pause anyway).
- **Organizer token**: `valid`, `absent` (no usable row: the organizer actions and join approvals are disabled), `undecryptable` (the row or `ORGANIZER_TOKEN_KEY` is wrong: wrong env file or key rotated by mistake).
- **Sync: not running (lock held)**: a second process holds `sync.lock.db`; `systemctl status chess-arena` should show one process.
- **Resync** on a tournament asks for a fresh authoritative fetch.

Server: `journalctl -u chess-arena -n 100 --no-pager` (structured JSON; no secrets, tokens, codes or raw IPs are logged by design), `systemctl list-timers 'chess-arena-*'`, `df -h /var/lib /var/backups`, `chronyc tracking`.
External: an uptime monitor on `https://<site>/healthz` (503 means the database is unreachable) and a dead-man's-switch for the backup timer are strongly advised; neither is provided here.

## 6. Release and rollback

**Release** (workstation, from a clean checkout of the tip of `main` or a `v*` tag, submodules at their pinned commit):

```bash
DEPLOY_HOST=admin@SERVER ./deploy/scripts/release.sh --dry-run   # refusals and the server's current release only
DEPLOY_HOST=admin@SERVER ./deploy/scripts/release.sh             # asks for the word RELEASE
```

It builds in a clean clone with the full gates (`format:check`, `lint`, `check`, `test`, `build`, `test:e2e`; `--skip-e2e` only when CI is green for that commit), ships a checksummed archive, installs the locked production dependencies on the server as the service user, **snapshots the database, migrates, then switches** the `current` symlink atomically, restarts, waits `HEALTH_TIMEOUT` (60 s) for `/healthz` and `/api/season/status`, and **rolls the symlink back automatically** if either fails. It keeps the 5 newest releases. `--purge-edge` purges the whole edge cache afterwards (needs `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ZONE_ID` in your shell).

**Migrations are forward-only.** A rollback swaps code, not schema. Therefore every migration must keep the _previous_ release working: **expand/contract**. Release N adds nullable columns and new tables and writes both shapes; only release N+1, after N has run cleanly, removes or renames what N no longer reads. Never drop or rename a column, change a type or add a NOT NULL without default in the same release that stops using it. If a change cannot follow this, schedule it (outside a live tournament, after an announcement), and treat the pre-migration snapshot as the rollback: `systemctl stop chess-arena`, `restore.sh`, point `current` at the old release, start.

**Manual rollback** (a release that is healthy but wrong):

```bash
ssh admin@SERVER
ls -1 /srv/chess-arena/releases                       # newest last
sudo ln -sfn /srv/chess-arena/releases/<previous> /srv/chess-arena/current.new && sudo mv -T /srv/chess-arena/current.new /srv/chess-arena/current
sudo systemctl restart chess-arena && arena status
```

If the bad release added migrations, check that the previous code runs on the new schema (it should, by the rule above) before you do this. Release directories are root-owned and read-only; to remove one by hand use `sudo rm -rf` with the full path, after checking it is neither `current` nor the previous one.

## 7. Backups, restore, and the audit anchor

**What is backed up**: hourly `VACUUM INTO` snapshot of `arena.db` (consistent while the service runs), `PRAGMA integrity_check` on each copy before it counts, mode 0600, kept as the newest 48 plus the newest of each of the last 30 UTC days (`BACKUP_KEEP_HOURLY`, `BACKUP_KEEP_DAILY`); a mirror of `media/sponsors/` (never rewritten, content-hashed); a daily audit-head file. With `RCLONE_REMOTE` set (R2, anything rclone speaks) each snapshot, the logos and the head file are also copied off the box with `copyto --immutable` / `copy --ignore-existing`: they never delete or overwrite anything remote, so a compromised host cannot erase the off-box copies through this path. Set an R2 lifecycle rule for expiry. A failing upload makes the unit exit 3 (visible in `systemctl --failed`); the local snapshot is kept.

**Not in any backup**: `ORGANIZER_TOKEN_KEY`, `ADMIN_SECRET_KEY` (and the previous one), the rclone credentials, the tunnel credentials, `/etc/chess-arena/env`. A restored database without the keys has a sealed organizer token and sealed TOTP secrets nobody can open: issue a new organizer token and re-enrol admins (section 8). The mirror itself can be rebuilt from Lichess (backfill); portal-only data (audit, sponsors, trophies, sessions, rules acceptances, appeals) cannot, which is why that is what the snapshots protect.

**Audit chain**: the audit log is hash chained and the database refuses updates and deletes by trigger, but someone with the file can rewrite a chain consistently. The daily head export is the defence: `audit-head-<time>.json` holds `{rows, seq, hash, intact}`. Keep these files **where an intruder on the server cannot edit them** (the rclone remote, with write-once or object-lock if you can; at minimum your own machine: `rclone copy remote:chess-arena/audit-head ~/arena-audit-heads`). Verify:

```bash
arena audit verify                                   # the same walk as /admin/audit (verifyAuditChain)
arena audit verify --anchor 1234:<hash from an off-box head file>   # also proves nothing before that point was rewritten or cut back
```

Exit 0 intact, 1 broken or anchor mismatch.

**Restore drill** (do it once on staging before launch, and once a quarter on a scratch copy):

```bash
# 1. pick the snapshot
ls -lt /var/backups/chess-arena/arena-*.db | head
# 2. stop the service (restore refuses while it is active), then rehearse: checks only, changes nothing
sudo systemctl stop chess-arena
sudo chess-arena-restore --dry-run /var/backups/chess-arena/arena-20260101T120000Z.db
# 3. do it
sudo chess-arena-restore /var/backups/chess-arena/arena-20260101T120000Z.db      # asks for the word RESTORE
arena migrate                                                                     # the snapshot may predate the current schema
arena audit verify --anchor <seq>:<hash>
# sponsor logos: copy back what is missing (never overwrites)
sudo -u chess-arena cp -n /var/backups/chess-arena/media/sponsors/* /var/lib/chess-arena/media/sponsors/
sudo systemctl start chess-arena && arena status
```

`restore.sh` (installed as `chess-arena-restore`) refuses while the service is active, runs `PRAGMA integrity_check` on the snapshot and on the staged copy, moves the live `-wal`/`-shm` aside, keeps the old database as `arena.db.pre-restore-<time>`, and swaps with one atomic rename. It deletes nothing. Delete the `pre-restore` files by hand when you are sure. Record in your notes the snapshot used, the time, how long it took, and the audit verification result.

**Gotcha**: a restore loses everything written after the snapshot (at most one hour): players who joined, results mirrored, admin actions. Lichess-side facts come back through sync; admin actions in that hour must be redone from the audit file you exported, and players told if a join or acceptance is missing.

## 8. Keys and tokens: rotation

**`ADMIN_SECRET_KEY`** (D-32): generate a new key. In `/etc/chess-arena/env` put the old value in `ADMIN_SECRET_KEY_PREVIOUS` and the new one in `ADMIN_SECRET_KEY`, `sudo systemctl restart chess-arena`. Each admin's TOTP secret is re-sealed with the new key at their next step-up (audited). When `arena portal admin status` shows everyone has stepped up since, remove `ADMIN_SECRET_KEY_PREVIOUS` and restart. Anyone who has not stepped up by then must be reset and re-enrolled. Do not rotate during a finalise.

**`ORGANIZER_TOKEN_KEY`**: the stored token cannot be re-sealed under a new key by any shipped command; rotate by issuing the token again: set the new key, restart, store a fresh organizer token (`portal organizer set-token`, section 3; it overwrites a row the old key cannot open), confirm `/admin/sync` shows the token `valid`.

**Organizer token rotation** (expiry in about a year, or any suspicion): create a new token in the organizer account (same scopes), store it with `portal organizer set-token` (it replaces the previous row), restart nothing (the provider reads the row on use), then **delete the old token in Lichess** (Preferences > API access tokens). Confirm on `/admin/sync`.

**Cloudflare purge token / rclone key / tunnel credentials**: create the new one, replace it in its place (`env` file or `/etc/cloudflared/`), restart the unit, delete the old one in the Cloudflare or R2 dashboard.

**Session cookies**: there is no signing key to rotate; sessions are opaque ids hashed in the database. To end every session: `arena portal admin reset <id>` signs one admin out everywhere; players can use "sign out everywhere"; for a full reset of players' sessions stop the service and run `sqlite3 /var/lib/chess-arena/arena.db "DELETE FROM session;"` as the service user (sessions are re-created at the next sign-in).

## 9. Incidents

For each: **what you see, what to do, what to tell people**. Write down times; the audit log and the journal are the evidence.

**Lichess is down or slow.** _See_: sync jobs stale, `lane paused`, creation features disabled with an explanation; the portal keeps serving the last mirror (degraded mode, nothing user-facing throws). _Do_: nothing; do not restart in a loop; check https://status.lichess.org (and its Mastodon/X account). Running tournaments continue on Lichess itself; results sync when it is back, the standings recompute from the mirror. If a deadline (season end, review hold) passes during the outage, the clock transitions still fire from persisted deadlines, but `closing -> review` waits for every tournament to be finished and re-synced. _Tell players_: "Lichess is having problems; results and standings update when it is back; no game counted on Lichess is lost."

**429 or a ban of the organizer account.** _See_: lane paused with a growing back-off (60 s up to 15 min); or 401/403 with the token `invalid`; or the account closed. _Do_: first prove the User-Agent is right and only one process runs; leave the lane to back off. If the account is restricted: **manual mode** (section 10). If the token is merely revoked or expired: issue a new one (section 8). Email Lichess (the address you used for the event email) with the account name and what happened. Switch to the second team leader for creating tournaments by hand on Lichess until fixed. _Tell players_: schedule changes if events are delayed.

**A cheater found after the season is final.** _See_: a `podium_watch` alert (runs daily for 180 days after `final`) or an appeal. _Do_: `/admin/flags` and `/admin/review/<season>`: evidence snapshot, confirm the Lichess flag (`tosViolation`/closed account). Disqualify the participant (fresh TOTP code), revoke the trophy (D-11: it never auto-promotes), let the 7-day appeal window run for the affected players, then **re-award explicitly** with a reason (a new TOTP code; this starts a new 180-day watch for the new winner). Publish an announcement (`/admin/announcements`). Every step is in the audit log. _Tell_: the Official Rules section 6-7 wording: what was found, what changed, who is the new podium, the appeal route. Never name a player beyond what the Rules allow.

**Compromised admin session or device.** _See_: an audit row you did not make, a step-up you did not do, a stolen laptop. _Do_, in this order: (1) `arena portal admin reset <id>` for that admin (deletes the TOTP and signs them out everywhere); (2) remove them from the Cloudflare Access policy; (3) if a key could have leaked, rotate `ADMIN_SECRET_KEY` (section 8) and the Access AUD is unchanged unless the application is recreated; (4) if the organizer token could have leaked: delete it in Lichess now, issue a new one; (5) `arena audit verify` and compare with the last off-box head: an anchor mismatch means the log was tampered with: stop, restore from a snapshot before the incident, and treat the host as compromised (rebuild it; rotate every secret). (6) Review `/admin/audit` for actions in the window and revert what is wrong through the console (disqualifications and revocations are explicit actions with their own undo: reinstate and re-award). _Tell_: only if player data or prizes were affected.

**Disk full.** _See_: write errors in the journal, `/healthz` 503, backup failures. _Do_: `df -h /var/lib /var/backups /`; `du -sh /var/backups/chess-arena/*`; lower `BACKUP_KEEP_HOURLY`, delete old snapshots by hand (keep the newest verified one and the audit-head files), `journalctl --vacuum-size=200M`, `sudo systemctl start chess-arena-gc`. SQLite needs free space for the WAL and for `VACUUM INTO` (about the size of the database); never delete `arena.db-wal` while the service runs. Then restart the service. Grow the disk before the next season.

**Clock skew.** _See_: countdown wrong for everyone, `chronyc tracking` not synchronised or a large offset, a season transition at the wrong moment. Deadlines are wall-clock UTC compared by the 1 s tick (D-20); chrony is slew-only so the clock never jumps. _Do_: `chronyc tracking`, `chronyc sources -v`; if the offset is large (seconds or more) fix it once by hand while the service is stopped: `sudo systemctl stop chess-arena; sudo chronyc makestep; sudo systemctl start chess-arena` (a one-off step is acceptable with the service down, never while it runs), then re-run `install-server.sh --check`. If a deadline fired early or late, the transitions are compare-and-set and audited; correct the schedule in the console and tell players the true times (the rules state deadlines in ICT).

**DB corruption.** _See_: `SQLITE_CORRUPT` or `database disk image is malformed` in the journal, `/healthz` 503, `PRAGMA integrity_check` not ok. _Do_: `sudo systemctl stop chess-arena`; keep the corrupt files (`cp -a /var/lib/chess-arena /root/corrupt-<date>`); find the newest snapshot that passes (`restore.sh --dry-run` checks it); restore (section 7), `arena migrate`, `arena audit verify --anchor ...`, start. Work lost since the snapshot is at most an hour; sync backfills the mirror. Find the cause (disk errors in `dmesg`, a full disk, a process writing the file as another user) before you go on.

**Accidental double finalise.** Finalising is a compare-and-set on the season status; a second attempt (second tab, double click, a colleague) gets the refusal `already_final` as an HTTP **409** and changes nothing; no second set of trophies is created. If it looks like it happened twice, `/admin/audit` shows one `season.finalise` row only. To change a result after final use disqualify/revoke/re-award (section above), never another finalise.

**Service will not start after a release or an env change.** `journalctl -u chess-arena -n 50`: an error `refusing to start: ...` lists every failed production check (HOST not loopback, ADDRESS_HEADER, ORIGIN shape, missing `ADMIN_SECRET_KEY`, missing `ACCESS_AUD`...). Fix `/etc/chess-arena/env`, `sudo systemctl restart chess-arena`. After 10 failed starts in 5 minutes systemd stops retrying: `sudo systemctl reset-failed chess-arena` first. If Cloudflare Access is down and admins are locked out, the **only** sanctioned escape is `ADMIN_ACCESS_GATE_OFF_UNTIL=<ISO time, at most 24 h ahead>` (logged at every start and audited at boot); remove it as soon as Access works.

## 10. Manual mode: what exists today (D-16, ARCHITECTURE §10)

**Honest status: the ladder is designed, the manual mode is not built.**

What works now if the organizer token is lost, revoked or the account is limited:

- The portal keeps serving everything already mirrored (standings, profiles, history, sponsors, countdown). A request that does not require the organizer token (the lane only fails requests marked `auth: 'organizer'` when no token is available) is still sent, so public reads for finished tournaments should keep syncing while the lane is not paused. This is read from the lane code, **not tested against a real ban**: confirm it in the staging dry run by revoking the token on the test account.
- Organizer actions that need the token are disabled with an explanation: creating tournaments from the console, accepting join requests automatically, announcements by pm.
- The workaround that needs no new code: a **second team leader creates the season's tournaments by hand on Lichess** with the same settings; they are then _not_ portal-created, and by D-17 they **score 0**. So, today, the real fallback is: restore the token (new token, section 8), or switch to the second organizer account by issuing its token, or pause the season and announce a new schedule.

What does **not** exist yet (do not promise it to players or sponsors):

- an admin form "paste tournament ids" for manual mode, and the low-rate anonymous fetch for them;
- an upload of a Lichess results export through the same zod parser;
- a way to count hand-made tournaments (the `created_by_portal` rule would need an audited admin override, which would weaken D-17 and must be decided by the owner);
- rung (c) (neutral-name portal, or the archived own platform) is a months-long project.

Decision for the owner before launch (also in the launch checklist): accept this gap for season 1 (the second leader + new token path above), or have the manual-mode admin form built first.
