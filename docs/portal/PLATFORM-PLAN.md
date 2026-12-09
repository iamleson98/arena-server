# Own-platform plan (2026-12-08)

The portal stops mirroring Lichess and becomes the front end of our own game server,
`arena-server` (Rust, the crates at the root of this repository). Contests run a few months and end
with cash prizes, so fairness and auditability come first. Design by the Fable advisor; owner
answers recorded below. The Lichess-based design stays in git history (tag `lichess-baseline`)
and in `docs/portal/archive/`.

## Decisions

| # | Decision | Status |
|---|---|---|
| 1 | The portal is this app (chess-arena), pivoted from Lichess to arena-server | owner: yes |
| 2 | Sign-in: Google (OIDC + PKCE) **and** own email + password accounts (needs an email service for verification and password reset) | owner: chosen |
| 3 | Repository: public; since 2026-12-09 one repository with arena-server (`github.com/iamleson98/arena-server`, the portal in `web/`, D-57) | owner: chosen |
| 4 | Board: our own Svelte component with sui; `chess.js` (BSD-2-Clause, pinned) for client legality and SAN; no chessground (GPL-3.0) | default |
| 5 | Hosting: one 6 vCPU VPS in Vietnam or Singapore; arena-server direct on :443 at `play.<domain>`; portal on loopback behind cloudflared at `chess.<domain>`, Cloudflare Access on `/admin` | default |
| 6 | Format: 10-week qualifier ladder played only in published sessions, then a video-proctored 8-player round-robin final that alone decides the cash | default |
| 7 | Time controls: 5+3 counts in the qualifier, 10+5 in the final | default |
| 8 | Sessions (ICT): Tue and Thu 20:00-22:00, Sat 20:00-22:30, Sun 15:00-17:00 | default |
| 9 | Final eligibility: 60 counted games, 20 distinct opponents, RD <= 80, a counted game in each of the last 3 weeks, rules accepted, no open fair-play flag, KYC passed | default |
| 10 | Pair cap 2 counted games per pair per ICT day; rated pairing of the same network blocked | default |
| 11 | No rating hint (D-09): everyone starts at 1500 | default |
| 12 | No spectator delay (arena D-53); no chat | default |
| 13 | Public name: a display name chosen at sign-up, not the Google name; the user id is not shown | default |
| 14 | Entry free; age 16+, guardian consent under 18; KYC for prize winners only | default |
| 15 | Cash for the final's top 3, stated gross of tax; non-cash prizes for ranks 4-8 | default |
| 16 | No arena tournaments (arena slice 9b); a fixture API for the final instead | default |
| 17 | Alerting through a chat webhook and an external uptime ping | default |
| 18 | A Vietnamese lawyer reviews online-game licensing (Decree 147/2024) and promotion registration (Decree 81/2018) before launch; it blocks launch, not development | owner to act |

## A. Architecture

- **Keep:** `server/auth` (sessions, CSRF, rate limits, roles, admin gate, TOTP step-up; not
  `oauth.ts`/`lichess-http.ts` as they are), `server/http`, `server/db`, the hash-chained
  `audit_log`, the outbox and scheduler shell of `server/sync`, `server/sponsors`,
  `server/seasons`, `season/lifecycle.ts`, `season/finalist.ts` scaffolding, tables
  `rules_version`, `appeal`, `announcement`, `trophy`, `podium_watch`, `flag_report`,
  `evidence_snapshot`, `session_net_hash`, i18n, the `/admin` shell, `/api/time`, the countdown,
  `deploy/portal/`.
- **Change:** `user` keyed by an integer id (never reused; it is the ticket `sub`, PROTOCOL §5.2,
  `1..=2^53-1`) with an `identity(provider, subject)` table (`google`, `password`); `auth/oauth.ts`
  becomes generic OIDC with PKCE; `server/lichess` becomes `server/arena` (typed REST client, zod
  at the boundary, one request lane, key from a file); sync jobs become a feed cursor over
  `GET /api/v1/feed?after_seq=` (idempotent by `seq`), a season-standings mirror and a ban
  reconciler; `tournament*` tables become `contest`, `fixture` and a `game` mirror with moves and
  clocks.
- **Delete (docs archived):** `server/organizer`, `organizer_token`, `team_member`,
  `rating_history_snapshot`, `season/bands.ts`, the points-table half of `season/scoring.ts`,
  FEATURES F2a, F3, F6 manual mode, `docs/portal/archive/lichess-portal/LICHESS.md`, LAUNCH-CHECKLIST B1, B2, B9, the mock
  Lichess e2e (e2e runs the real arena binary with `--dev-memory-journal`), skill `lichess-sync`
  (becomes `arena-sync`).
- **Rules that change in AGENTS.md:** pages and loads never call arena REST; the browser talks
  to arena only over `/ws`, `/watch` and `/pub/v1`; only `server/sync` and admin actions use
  `/api/v1`. The ladder rating is computed once by arena-core's pure fold (arena D-56); the
  portal mirrors it, stores a snapshot hash at freeze, and computes only the final stage's
  scores, tie-breaks and podium.
- **Tickets:** `POST /api/play/ticket` (session + CSRF, `no-store`, about 6 a minute per user,
  refused for banned users and users who have not accepted the rules) signs a 30 s PASETO
  v4.public ticket with `node:crypto` Ed25519 (tested against the official vectors and a fixture
  arena's `auth.rs` verifies). The ticket goes in the first WS frame, never a URL. Arena's Origin
  allow list holds the portal origin; the portal CSP `connect-src` holds the arena host.
- **Identity for prizes:** one person, one account by the rules, device and network signals, and
  KYC of prize winners (ID plus a bank account in the same name, one prize per natural person).

## B. Player UI (Svelte 5 + sui, mobile first, vi at the root, `/en`)

`/` countdown, live games, top 10, sponsors · `/play` quick-pair tiles (the contest control
highlighted), friend challenge, resume from `hello.g` · `/c#<token>` accept a challenge (token in
the fragment) · `/game/[id]` one page for player, spectator and replay · `/watch` live list ·
`/players/[name]` ratings, chart, games, trophies (a non-canonical spelling of the name gets a 301) · `/leaderboard/[perf]`, `/standings` ·
`/contest` join, schedule in ICT, what is still missing · `/final` crosstable · `/rules`,
`/appeal`, `/me` · report button on the game page. In-app notifications only (toasts,
announcement banner, session countdown, optional browser Notification API).

Board: `web/src/lib/features/board/`, pointer events (drag and tap-tap), legal destinations, one
premove, promotion picker, last-move and check highlights, own or CC0 sounds, the original
`pieces.svg` from arena-server's viewer, socket and game logic ported from
`crates/arena-server/viewer/assets/`. Clocks from the `hello.ts`/`n.ts` offset on
`performance.now()`. PROTOCOL §5.5-5.6 exactly: backoff with jitter, resume token, `full` on
reconnect, no automatic reconnect on 4409 or 4403, `end` with `arch` is final. No `$app` imports
in the board and client so hocvui.org can embed them later.

## C. Contest

- Qualifier (10 weeks): the arena season ladder (Glicko-2 from 1500, friend challenges and
  rematches excluded) plus session windows (only games started inside published sessions
  count), one exact time control (5+3), a void-window list and an exclusion list.
- Final (one weekend): top 8 eligible, single round robin at 10+5 on camera; Berger colours, seeds
  1-4 get the extra white. Reserves: ranks 9-10.
- Ranking: qualifier by season rating, then counted games, then head-to-head. Final by points,
  head-to-head, Sonneborn-Berger, wins, then for first place only a 3+2 two-game playoff and
  armageddon; other ties share places and split prizes.
- Pairing: rating window +-50 widening to +-500 over 30 s, last opponent avoided
  (`arena-core/src/pairing.rs`), same-network rule on, random colour in rated pools.
- Schedule: two weeks of open beta, 10 weeks of qualifier, one review week, the final, seven days
  of review before payout.
- Incidents: `aborted` and `noStart` never count; a player's own disconnect is the player's risk;
  a server incident is handled by an audited void window declared in the rules; a final game
  broken by the server is replayed from move 1 with the same colours. Rules freeze at the start; a
  disqualification removes the player and the fold is replayed without their games. One appeal
  per player during review, answered in writing.

## D. Fair play

Portal: move-time statistics from the mirrored clocks (`season/finalist.ts`); an offline
Stockfish CLI (separate process, off the game box) reporting ACPL and top-1/top-3 match outside
book and forced moves for the top 20, reported players and every final game; report button,
admin review queue, warn/cooldown/ban workflow (a ban stops tickets, calls
`POST /api/v1/revoke`, audited in the same transaction); a reconciler re-pushes active bans every
30 s. Collusion signals in the report (never automatic): shared /24 and device ids, pair
frequency, quick losses and instant resignations to one opponent, new accounts feeding one
leader, concentration of season gain on three opponents. Manual: every finalist reviewed before
invitations; the final proctored (camera plus screen share, recorded).

## E. Legal and operational flags (owner; not legal advice)

Free entry; online-game licensing (Decree 147/2024); promotion registration (Commercial Law,
Decree 81/2018); 10 % personal income tax withheld on prizes above 10 million VND; minors and
guardian consent, payout to the guardian; personal data (Decree 13/2023, 2025 law), a privacy
notice, a cross-border dossier if hosted abroad, KYC documents encrypted and deleted after the
retention period; rules text adapted from `OFFICIAL-RULES-DRAFT.md` with every "Lichess
decides" clause removed; bank transfer to the KYC name; "provisional, subject to fair-play
review" until final.

## G. Arena-server gaps

| Priority | Gap |
|---|---|
| P0 | ARCHITECTURE §13 risk 6: free players on `EndDurable` (as rematch already does, D-50) |
| P0 | Network hash into the lobby (D-42) |
| P0 | Season rules: session windows, exact time control, exclusion list, void windows |
| P0 | Load ladder again on the real box from Vietnam with the abuse limits on |
| P1 | Fixture API (`POST /api/v1/fixtures`, a new create flag) for the final |
| P1 | Persisted bans |
| P1 | CAPACITY "To measure on the VPS" items; alerting |
| P2 | Colour balance by history, PROXY v2, in-protocol blur flag |

## H. Slices

| # | Slice | Repo | Depends on | Review |
|---|---|---|---|---|
| 0 | Baseline commit; doc pivot; archive Lichess docs | portal | - | orchestrator |
| 1a | Integer user id, `identity`, Google OIDC, email + password accounts | portal | 0 | Opus, xhigh |
| 1b | Ticket signer and `/api/play/ticket` | portal | 1a | Opus, xhigh |
| 1c | Arena client, board, `/play`, `/game/[id]`, `/watch` | portal | 0 | Opus on the socket state machine |
| 1d | Risk 6 fix; network hash; keyring and Origin config | arena | - | Opus |
| 2 | Feed mirror, replay with PGN, profiles, leaderboards | portal | 1 | Opus (sync) |
| 3 | Season rules (sessions, exact control, exclusions, void windows), ban persistence | arena | - | Opus |
| 4 | Contest: join, rules acceptance, schedule, standings mirror, eligibility progress, admin | portal | 2, 3 | orchestrator |
| 5 | Fair play: statistics, Stockfish CLI, reports, ban workflow; `grantTicket` refuses an active portal ban (`banned`) in the same read; device-hash sightings table | portal | 2 | Opus on disqualification |
| 6 | Fixture API; round robin, tie-breaks (pure, property-tested), final console | both | 3, 4 | Opus |
| 7 | KYC, payout records, podium | portal | 4 | Opus, xhigh |
| 8 | Production VPS, load test, restore drill, one-week dry-run season | both | all | owner + Opus |

Slice 1 is done when two real users on phones sign in and quick-pair a rated 5+3, a third
watches as a guest, the `rating` frame shows, a reload mid-game resumes and `kill -9` on arena
resumes the game.

Deploy-ready: all gates green in both repos; load ladder at twice the expected peak with limits
on, recorded in `docs/portal/CAPACITY.md`; restore drill for both databases; a graceful deploy during
live games loses nothing; a ban survives a restart; season standings equal an independent replay
from a backup; a dry-run season finalised including a disqualification and an appeal; rules and
privacy notice in vi and en; legal flags answered; alerting fires in a test; rollback rehearsed.
