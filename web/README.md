# Chess Arena web

SvelteKit app of the season portal. Design: `../docs/portal/ARCHITECTURE.md`, `../docs/portal/DESIGN.md`.

```bash
git submodule update --init            # from the repo root: web/vendor/sui
cd web && bun install
cp .env.example .env                   # then adjust ORIGIN/PORT if needed
bun run db:migrate                     # creates ./data/arena.db
bun run dev                            # http://localhost:3003 (Vietnamese), /en for English
```

| Command                                   | What                                                                             |
| ----------------------------------------- | -------------------------------------------------------------------------------- |
| `bun run build`                           | production build into `build/`                                                   |
| `node build`                              | run it (reads `HOST`, `PORT`, `ORIGIN`, `DATABASE_PATH`... from the environment) |
| `bun run check` / `lint` / `format:check` | types, eslint (zero warnings), prettier                                          |
| `bun run test`                            | vitest (migrations, headers, Origin check, i18n parity)                          |
| `bun run test:e2e`                        | playwright against the production build and the seeded demo database             |
| `bun run test:e2e:access`                 | the admin console with the Cloudflare Access gate ON (second server, port 4174)  |
| `bun run portal -- admin <command>`       | server-side admin tasks: `enrol`, `reset`, `status` (see Operations)             |
| `bun run db:generate` / `db:migrate`      | drizzle migrations: generate from `schema.ts` / apply                            |

`/healthz` pings the database; `/api/time` returns `{ now }` for the countdown. Both are `no-store`.
The `/dev/sui` page (development only) exercises `SuiButton`, `SuiInput` and `createSuiForm`.

## Demo data (public pages, screenshots, Playwright)

`bun run seed:demo` builds a deterministic demo database (never in production: it refuses
`NODE_ENV=production` and `./data/arena.db`). It holds a live season (about 42 % elapsed), 40 players,
8 finished, 1 running and 3 upcoming tournaments, official standings and a live projection, five sponsors
(logos under `MEDIA_DIR`), an announcement, a previous final season with a podium, and sessions with
known dev tokens. Only rows are written; the app has no bypass. The cookies go to the gitignored
`data/demo-cookies.json` (`player` joined, `visitor` signed in without joining, `admin` step-up verified,
`adminFresh` not verified; `adminTotpBase32` is the demo admin's TOTP secret).

```bash
export ADMIN_SECRET_KEY=$(openssl rand -base64 32)     # seals the demo TOTP secret
DATABASE_PATH=./data/demo.db bun run seed:demo
bun run build
HOST=127.0.0.1 PORT=4173 ORIGIN=http://127.0.0.1:4173 DATABASE_PATH=./data/demo.db \
  AUTH_INSECURE_DEV_COOKIES=true ADMIN_LICHESS_IDS=demo_admin ADMIN_SECRET_KEY=$ADMIN_SECRET_KEY node build
```

For `bun run dev` use the same variables with `ORIGIN=http://localhost:3003`. Then add a cookie from
`data/demo-cookies.json` (name `dev-session`) in the browser to act as that user. `bun run test:e2e`
seeds `data/e2e.db` this way before it starts the server.
`SCREENSHOTS=1 bun run test:e2e -- tests/e2e/public/screenshots.spec.ts` writes full-page screenshots of the
public pages (375, 768, 1280 wide, both themes) to the gitignored `tests/e2e/screenshots-public/`.

## Playing locally against a real arena-server

The play pages (`/play`, `/c`, `/game/<id>`, `/watch`) talk to arena-server directly from the
browser. `scripts/arena-dev.ts` runs one built from the Rust workspace at the repository root
(`..` from `web/`, or `ARENA_SERVER_DIR` for another checkout) with a dev configuration in `data/arena-dev/`: a
self-signed certificate, a resume key, the portal's device hash key and an Ed25519 ticket key
whose public half is in the arena keyring under the kid `portal-dev`; the portal origins are on
its Origin allow list.

```bash
bun run arena:dev -- --build          # cargo build --release -p arena-server (at ..), then start it
# (--fresh wipes its database, --memory uses --dev-memory-journal, --port 4190 by default)

AUTH_INSECURE_DEV_COOKIES=true PUBLIC_ARENA_URL=/__arena ARENA_DEV_PROXY=https://127.0.0.1:4190 \
ARENA_TICKET_KID=portal-dev ARENA_TICKET_KEY_FILE=data/arena-dev/ticket-ed25519.pem \
DEVICE_HASH_KEY_FILE=data/arena-dev/device-hash.key bun run dev
```

Sign in at `http://localhost:3003/signin` with two accounts whose email is verified, one per
browser profile (or a private window): `bun run seed:demo` makes `demo_player@demo.test`
(password `demo-password-2026`), and a second account signs up at `/signup` (with the default
`MAIL_TRANSPORT=file` the confirmation link lands in `data/outbox/`). Pick 5+3 on `/play` in
both and watch from a third window, signed out, at `/watch`. The dev server proxies `/__arena`
to the arena's TLS port, so the browser never meets the self-signed certificate. Each player
socket fetches its ticket from `POST /api/play/ticket` (session and same-origin, 30 s, about six
a minute; refused with a reason for an unverified email, a disabled account or rules not
accepted).

`bun run test:e2e:arena` runs the same flow in Playwright against the real binary (it skips,
saying how to build it, when `target/release/arena` is missing; `PLAYWRIGHT_CHANNEL=chrome` uses
the installed Chrome).

In production `PUBLIC_ARENA_URL` is the arena origin (`https://play.<domain>`), set both when
building (it joins the CSP `connect-src`) and when running.

## Operations: the admin console

- **Second factor.** Every admin mutation, and reading finalist evidence, needs a TOTP step-up of at
  most 5 minutes (`ADMIN_STEPUP_MINUTES`); an irreversible prize action also takes a fresh code in
  its own form (`requireFreshCode`). `/admin/**` sits behind Cloudflare Access as well: production
  refuses to start without `ACCESS_AUD` and `ACCESS_TEAM_DOMAIN`, and refuses `ADMIN_ACCESS_GATE=off`.
  The only way to run without that gate is a window, `ADMIN_ACCESS_GATE_OFF_UNTIL=<ISO time, at most
24 h ahead>`, which is logged and written to the audit log at boot (DECISIONS D-31).
- **Enrolment** (once per admin, who must have signed in with Lichess first):
  `bun run portal -- admin enrol <lichess_id>` prints a one-time code (15 minutes). The admin opens
  `/admin/enrol` signed in, enters it, adds the shown secret to an authenticator app and types the
  first code. `admin reset <lichess_id>` deletes the TOTP and signs that admin out everywhere (the
  recovery path, and the way out of a lockout: 5 wrong codes lock 15 minutes and end the session
  that tried them, the 3rd lockout within 24 h locks until a reset). `admin status` lists who is
  enrolled, locked, or holds a pending code. Every outcome is in the hash-chained audit log.
- **Run the CLI as the service user, never as root.** It opens the same SQLite file as the server
  (`DATABASE_PATH`, WAL, so the server can keep running) and refuses to run as root or as a user
  that does not own that file. The database, its `-wal` and `-shm` files must be mode `0600` and
  owned by the service user: `chmod 600 data/arena.db*` once, and start the service with
  `UMask=0077` (systemd) so new files stay private. `ADMIN_SECRET_KEY` stays out of backups.
- **Key rotation** (DECISIONS D-32): set the new key in `ADMIN_SECRET_KEY` and the old one in
  `ADMIN_SECRET_KEY_PREVIOUS`, restart, and every secret is re-sealed on its owner's next step-up;
  drop the old key once `admin status` shows everyone has stepped up since (or reset the stragglers).
