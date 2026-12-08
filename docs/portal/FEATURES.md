# Product requirements (own platform)

A season-long chess contest with cash prizes. Players sign in on the portal and play on our
own game server, `arena-server`; a 10-week qualifier ladder leads to a proctored 8-player final.
Plan and decisions: `docs/portal/PLATFORM-PLAN.md`, `docs/portal/DECISIONS.md` D-35 onwards. Design:
`docs/portal/ARCHITECTURE.md`. The Lichess-based requirements are archived in
`docs/portal/archive/lichess-portal/FEATURES.md`.

**Status** of each item: **built** (kept from the Lichess baseline, may need adapting),
**planned (slice N)** as in PLATFORM-PLAN §H. Every user-facing string exists in Vietnamese
(at the root) and English (`/en`); every screen has loading, error with retry, empty and data
states.

## F1. Accounts and sign-in (planned, slice 1a)

- Sign in with **Google** (OIDC + PKCE) or with **email + password** (D-36). One account per
  person (rules); several identities may link to one account.
- Email accounts: verification mail before the first rated game; password reset by mail; both
  tokens single use, short lived, stored hashed; passwords hashed with scrypt (D-55).
- At sign-up the player chooses a **display name** (1-20 characters, NFC, arena PROTOCOL §5.2
  rules), shown publicly instead of the Google name; the user id is never shown (D-47).
- Age 16+ declared; under 18 needs guardian consent recorded before the contest (D-48).
- Sessions, CSRF, rate limits, roles, the `/admin` gate and TOTP step-up: **built** (kept).
- Acceptance: a Google user and a password user each sign up on a phone, pick a name and reach
  `/play`; a reset link works once; no password, token or code appears in a log.

## F2. Play (planned, slices 1b, 1c)

- `/play`: quick-pair tiles (the contest control 5+3 highlighted), friend challenge by link
  (`/c#<token>`, token in the fragment), resume a running game from `hello.g`.
- `/game/[id]`: one page for player, spectator and replay. Our own board (D-38): drag and
  tap-tap, legal destinations, one premove, promotion picker, last-move and check highlights,
  sounds, clocks from the server offset on `performance.now()`.
- Connection per arena PROTOCOL §5.5-5.6: backoff with jitter, resume token, `full` on
  reconnect, no automatic reconnect on 4409 or 4403, `end` with `arch` is final; the `rating`
  frame shows the change.
- Tickets (D-53): issued by `POST /api/play/ticket` only to signed-in players who accepted the
  rules and are not banned; never in a URL.
- In-app notifications only: toasts, announcement banner, session countdown, optional browser
  Notification API. No chat (D-46).
- Acceptance (slice 1 done): two real users on phones sign in and quick-pair a rated 5+3, a
  third watches as a guest, the `rating` frame shows, a reload mid-game resumes and `kill -9` on
  arena resumes the game.

## F3. Watch, replay, profiles, leaderboards (planned, slices 1c, 2)

- `/watch` live list and guest watching over arena `/watch` and `/pub/v1` (no account needed).
- Replay of finished games with moves, clocks and PGN download from the mirror.
- `/players/[id]`: display name, ratings, rating chart, games, trophies.
- `/leaderboard/[perf]`, `/standings` (qualifier ladder).
- Home `/`: countdown, live games, top 10, sponsors.

## F4. Contest (planned, slices 4, 6)

- **Qualifier** (10 weeks): the arena season ladder (Glicko-2 from 1500, D-45); only rated 5+3
  games from quick pairing started inside a published session count (D-41, D-42); at most 2
  counted games per pair per ICT day; rated pairing on the same network blocked (D-44);
  void windows and an exclusion list declared by the organizer.
- `/contest`: join, rules acceptance, schedule in ICT, and what each player still misses for
  final eligibility (D-43: 60 games, 20 opponents, RD <= 80, a game in each of the last 3
  weeks, rules accepted, no open fair-play flag, KYC passed).
- Qualifier ranking: season rating, then counted games, then head-to-head.
- **Final** (one weekend): top 8 eligible, single round robin at 10+5 on camera, Berger colours,
  seeds 1-4 get the extra white, reserves ranks 9-10. Ranking: points, head-to-head,
  Sonneborn-Berger, wins; for first place only a 3+2 two-game playoff then armageddon; other ties
  share places and split prizes (D-40). `/final` shows the crosstable.
- Schedule: 2 weeks open beta, 10 weeks qualifier, 1 review week, the final, 7 days review
  before payout.
- Incidents: `aborted` and `noStart` never count; a player's own disconnect is the player's
  risk; a server incident is handled by an audited void window; a final game broken by the
  server is replayed from move 1 with the same colours.
- Rules freeze at the start; a disqualification removes the player and the fold is replayed
  without their games.
- Lifecycle, countdown, `/api/time`: **built** (kept).
- Acceptance: season standings equal an independent replay from a backup; a dry-run season
  finalises including a disqualification and an appeal.

## F5. Sponsors on the home page (built)

- Sponsors grouped by tier (title, gold, silver, bronze) with logo, name, blurb (vi + en) and
  link. Logos PNG/WebP/JPEG <= 1 MB, validated and re-encoded, SVG rejected; https links only.
- Links through `/r/{id}` (302, click count, `rel="sponsored noopener noreferrer"`); impressions
  via `sendBeacon` to `/api/i`, reported as estimates; no third-party scripts.
- Admin-editable fields: name, tier, logo, link, blurb, sort order, active window, an optional
  amount with currency and a "show amount publicly" switch (off by default). Every change
  audited. The portal never handles payments from sponsors.

## F6. Sync with arena-server (planned, slice 2)

- The portal mirrors archived games (feed cursor, moves and clocks), season standings and
  ratings; it pushes bans (ARCHITECTURE §4).
- Every page with mirrored data shows its age; a stale banner at 3x the job cadence; arena
  being down never breaks the portal.
- Admin sync dashboard: last run per job, lag, errors, pauses, "resync now". **Built** shell.
- Acceptance: stopping arena for 30 minutes leaves the portal up with a stale banner; it catches
  up within two cycles after arena returns, without duplicates.

## F7. Admin console (`/admin`)

Built shell (Cloudflare Access, TOTP step-up, audit log, sponsors, announcements, appeals). To
add: contest config, sessions, void windows, exclusions (slice 4), fair-play queue and bans
(slice 5), final fixtures and console (slice 6), KYC and payouts (slice 7). Every mutation is
audited in the same transaction and needs step-up.

## F8. Rules, appeals, communications (built in part)

- Rules page in vi and en (`docs/portal/OFFICIAL-RULES-DRAFT.md`, pending lawyer review, D-52);
  versioned, prospective changes only, re-acceptance on material change.
- One appeal per player during review, answered in writing.
- Announcement banner; deadlines shown in local time plus ICT.

## F9. Fair play (planned, slice 5)

- Move-time statistics from mirrored clocks; an offline Stockfish CLI (off the game box)
  reporting ACPL and top-1/top-3 match outside book and forced moves, for the top 20, reported
  players and every final game.
- Report button on the game page; admin review queue; warn, cooldown, ban. A ban stops tickets,
  calls arena revoke, is audited in the same transaction and re-pushed every 30 s.
- Collusion signals shown to the reviewer, never acted on automatically: shared /24 and device
  ids, pair frequency, quick losses and instant resignations to one opponent, new accounts
  feeding one leader, season gain concentrated on three opponents.
- Every finalist reviewed before invitations; the final proctored (camera plus screen share,
  recorded).

## F10. Prizes, KYC, podium (planned, slice 7)

- Cash for the final's top 3, gross of tax; non-cash prizes for ranks 4-8 (D-49).
- KYC of prize winners only: ID plus a bank account in the same name; one prize per natural
  person; payout to the guardian for minors. Documents encrypted, deleted after the retention
  period.
- Podium "provisional, subject to fair-play review" until final; trophies on profiles; revoke
  never auto-promotes (D-11).

## Out of scope

Arena tournaments (D-50), chat, spectator delay (D-46), mobile apps, entry fees or any payment
from players, rating import (D-45).
