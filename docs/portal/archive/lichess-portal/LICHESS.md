# Lichess API facts we rely on

Source: official OpenAPI spec, `github.com/lichess-org/api` (`doc/specs`), read 2026-11-18.
`lichess.org/api`, `/terms-of-service` and `/faq` returned HTTP 403 to automated fetches, so
**terms and FAQ are unverified** (see "Open verification items"). Re-read the spec
before pinning behaviour; a contract test with recorded fixtures guards the client.

## Rules of the road

- Every request MUST carry a `User-Agent` naming the site or a contact; otherwise it may be
  rejected or rate limited.
- **One request at a time.** On HTTP 429 stop, wait at least a minute (some limits are
  longer), then resume with backoff. The sync engine owns one global request lane.
- NDJSON endpoints are streamed; consume line by line, never buffer a whole stream.

## Auth (OAuth 2, Authorization Code + PKCE)

- Authorize `https://lichess.org/oauth`, token `https://lichess.org/api/token`.
  Public client: no client secret, any unique `client_id`, only `S256` challenge.
- Tokens last about a year, no refresh token. Scopes we use:
    - _Player login_: none (identity from `GET /api/account` with the token), so we ask for
      nothing sensitive. `email:read` only if the owner decides finalists must give a contact
      email (whether Lichess verifies it is **unclear**).
    - _Organizer token_ of a **dedicated organizer account** (team leader, not the owner's
      personal account), stored server-side, encrypted, never in a backup: `tournament:write`
      (create arenas and swiss), `team:read`, `team:lead` (accept join requests; pm-all and
      kick only if needed).
- Player tokens are revoked (`DELETE /api/token`) right after `GET /api/account`.
- Never put a token in a URL, a log or the client bundle.

## Tournaments

- **Create arena** `POST /api/tournament` (form-encoded, `tournament:write`), 12 public or
  24 private per day. Fields: `name` (2-30), `clockTime` (min), `clockIncrement`,
  `minutes` (20-720), `startDate` ms or `waitMinutes`, `rated`, `berserkable`, `streakable`,
  `hasChat`, `description`, `password` (private),
  **`conditions.teamMember.teamId`**, **`conditions.allowList`** (comma separated
  usernames; only they can enter), `conditions.minRating.rating`, `conditions.maxRating.rating`,
  `conditions.nbRatedGame.nb`, `conditions.accountAge` (days), `conditions.bots`.
  Duration sanity: `3 <= minutes*60 / (96*clockTime + 48*clockIncrement + 15) <= 150`;
  0+1 and 15 s tournaments cannot be rated.
- **Create swiss** `POST /api/swiss/new/{teamId}` (team leader, `tournament:write`), 12/day:
  `clock.limit` s, `clock.increment`, `nbRounds` 3-100, `startsAt`, `roundInterval`, …
- **Read**: `GET /api/tournament/{id}`, `GET /api/swiss/{id}` (status), lists
  `GET /api/team/{teamId}/arena`, `/swiss`, `GET /api/tournament` (current schedule).
- **Results (NDJSON)**: arena `GET /api/tournament/{id}/results?nb=` →
  `{rank, score, rating, username, performance, title?, team?}` (`sheet` is expensive; avoid);
  swiss `GET /api/swiss/{id}/results` → `{rank, points, tieBreak, rating, username, performance, absent?}`.
  Results of a running tournament can be inconsistent while streaming: **use finished
  tournaments for authoritative standings**; poll running ones only for the live view.
- **Games (NDJSON)**: `GET /api/tournament/{id}/games` and `/api/swiss/{id}/games`:
  `clocks=true` (centiseconds per ply), `evals=true`, `accuracy=true`, `moves`, `opening`,
  `player=` filter; throttled 20 games/s anonymous, 30 games/s with OAuth.
  Game JSON: id, rated, variant, speed, perf, createdAt, lastMoveAt, status, source,
  players (user, rating, analysis{inaccuracy, mistake, blunder, acpl, accuracy}), winner, clock.

## Players and teams

- `POST /api/users` (body: ids separated by commas, **max 300 per call**, authenticated
  limit 10 000 users / 10 min, 150 000 / day). Fields we use: `id`, `username`, `createdAt`,
  `seenAt`, `playTime`, `count`, `perfs`, `title`, `verified`, **`disabled`** (account closed)
  and **`tosViolation`** (account marked for violating Lichess terms; both appear only when true).
- `GET /api/team/{teamId}/users` NDJSON, up to 5 000 members (`full=true` limits to 1 000);
  OAuth only if the member list is private. `GET /api/team/of/{username}` is used beyond the
  5 000 listing limit, together with membership tracked from accepted requests.
- Join requests: `GET /api/team/{teamId}/requests`,
  `POST .../request/{userId}/accept|decline`, kick `POST .../kick/{userId}`,
  `POST /team/{teamId}/pm-all` (all `team:lead`).
- `GET /api/user/{username}/rating-history` (snapshotted: peak rating per perf since season
  start for rating-capped brackets), `GET /api/user/{username}/perf/{perf}` for charts.
- Organizer idempotency: the tournament `description` carries `[sa:<ULID>]`; before any
  retry the team's arena/swiss list is scanned for that marker. The 12-per-day creation
  quota is counted locally in `sync_state`.
- Request priorities on the single lane: organizer actions > finalize > live > profiles >
  games export (games exports resumable per tournament, only when the lane is idle).

## Cheat handling

Lichess marks engine/cheating accounts itself (`tosViolation`, `disabled`). We read those
flags and exclude flagged accounts ourselves at every recompute (never relying on Lichess
re-ranking). Requesting server analysis for a game is
**not available through the documented API**; for the finalists the portal exports the
games (PGN with clocks) for the owner's offline engine check and reads Lichess accuracy
when a player already has analysis.

## Open verification items (owner, before the season goes live)

1. **Lichess terms/FAQ on prize or sponsored events, commercial use of the API and use of the
   Lichess name/logo.** Read `lichess.org/terms-of-service` and `/faq` in a browser; if prize
   events are restricted, follow the fallback ladder (DECISIONS D-16, ARCHITECTURE §10).
   No Lichess logo or trade dress; footer "Independent event, not affiliated with or endorsed
   by Lichess.org"; use the text "Play on Lichess".
2. Retroactive results: whether Lichess updates a finished arena's results after it closes
   a cheater, **and how long after** (we re-sync finished tournaments at +10 min, +1 h, +24 h
   and daily for 7 days, then watch the podium for 180 days).
3. Whether `email:read` returns a verified address.
4. Whether `allowList` has a length limit (otherwise we use `teamMember` for open events and
   `allowList` only for invitational finals).
5. Semantics of `conditions.maxRating`: current rating at entry only, or also checked later
   (we assume current only and enforce the peak rule ourselves, D-26).
6. **Email Lichess an event description** (prizes, sponsors, API use, team) and obtain a
   written reply before launch; this is the main risk control.

## Closed-event controls (checked in the spec, 2026-11-18)

- `POST /api/tournament/{id}` updates an arena after creation (same form fields incl. `password` and
  `conditions.allowList`; the clock fields stay required; avoid changing a running tournament);
  `POST /api/swiss/{id}/edit` exists for swiss. So an allow-list can be refreshed before the start.
- `POST /api/tournament/{id}/join` accepts a `password`, which "can also be a user-specific entry code
  generated and shared by the organizer" (see lichess-org/api-demo `example/tournament-entry-code`);
  it needs the joining player's own `tournament:write` token, which we never keep, so players enter
  the code on lichess.org themselves.
- Private tournaments: 24 per day (public: 12). Open items: maximum allow-list length; exact entry-code
  derivation (read the api-demo example before implementing).
- `GET /api/user/{u}/rating-history` has **one point per day** (the last rating of that day, month 0-11), so a
  same-day peak can be missed; the peak snapshot counts the rating held at the season start plus every daily
  point since. Swiss rating caps are not readable from the swiss list: they come from the portal's own
  creation intent.
