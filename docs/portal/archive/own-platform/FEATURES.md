# v1 product requirements (owner-mandated)

Three features are must-haves and block release. Each lists what the user can do,
the server pieces, the REST/socket surface (`PROTOCOL.md`), and the acceptance test.

## F1. Login and accounts

- Register with username + password (email optional), log in, log out, guest play
  (unrated, no email). Cloudflare Turnstile on register and on repeated login failures.
- Sessions: opaque 256-bit token in an `HttpOnly; Secure; SameSite=Lax` cookie, hashed
  in the DB; "remember me" 30 days, else 24 h sliding. List and revoke own sessions.
- Password reset by e-mail link when an e-mail is set (SMTP settings via env; the mail
  sender is an interface, not a new service). Change password and e-mail in settings;
  changing the password revokes other sessions.
- Brute-force protection: per-IP and per-username rate limit, exponential delay,
  argon2id on a dedicated 2-thread pool (login cannot starve the runtime).
- Username rules and reserved names; case-insensitive unique; banned/closed accounts.
- Acceptance: register → log in → reload keeps session → log out; wrong password 20× is
  throttled; guest can play unrated and upgrade to a registered account keeping the game history.

## F2. Ranking

- Glicko-2 rating per perf (bullet, blitz, rapid, classical), provisional until RD < 110,
  rating floor 600, rating-history points stored per game.
- Leaderboards: top 100 per perf (cached 30 s), plus "my rank" for any user via an index
  on `(perf, rating)` (rank = 1 + count of higher-rated active players; players inactive
    > 90 days or provisional are excluded from public ranking). Weekly and all-time
    > tournament leaderboards.
- Profile: current ratings and rank per perf, rating graph, win/draw/loss counts,
  recent games, tournament results. Rank and rating delta shown on the game-end screen.
- Acceptance: after a rated game both players' ratings, ranks and history update within
  250 ms of game end; the leaderboard reflects it within 30 s; ratings are never changed
  by unrated or aborted games.

## F3. Finding a competition

- **Play now**: pick a time control → quick pairing (`seek`), rating window widens with
  waiting time (`ARCHITECTURE.md` §3.4). Shows queue size and estimated wait.
- **Tournaments**: browse upcoming/running/finished arena tournaments, filter by perf,
  time control, start time and rating bracket; one-click join/withdraw; countdown;
  live standings. A scheduler creates recurring tournaments (hourly bullet, hourly blitz,
  daily rapid, weekly classical) and rating-capped ones (e.g. ≤ 1600, ≤ 2000) so every
  rating level has a competition.
- **Recommended**: the `Play` page shows "next tournament for you" (next start time that
  matches the user's rating and perf) and the quickest pairing option.
- **Find a player**: search users by name prefix, view profile, send a challenge
  (private link or direct to an online user); open challenge link `/c/<token>`.
- **Watch**: live games list, top-rated live game (TV).
- Acceptance: a new user can, in three clicks from login, be in a game (quick pairing) or
  registered in the next matching tournament; with 1 000 seeded players in one pool the
  p99 pairing wait stays under 3 s once ≥ 20 compatible seeks exist.

## F4. Season competition (the product's purpose)

The site runs a multi-month **season** with a visible countdown. At the end, the
top 3 players receive trophies (podium: gold, silver, bronze). The owner configures
everything; one season is live at a time, the next can be scheduled.

- **Lifecycle** (`season.status`): `scheduled` → `live` → `closing` → `review` → `final`.
    - `live`: countdown to `ends_at` on the home page and every game page header.
    - `closing`: from `ends_at` no new season games start (seeks and tournament pairings
      for season perfs stop counting); games already running finish and count
      (bounded by their clocks, hard cap 2 h). Standings freeze when the last one ends.
    - `review`: a **provisional podium** is computed; the owner has a hold period
      (default 7 days) to inspect the finalists' report and disqualify cheaters.
      The countdown shows "results in …".
    - `final`: trophies are awarded to the final top 3, the podium page is public, trophies
      appear on profiles. Immutable afterwards (corrections are a new audited action).
- **Ranking rule** (default, configurable per season through `ranking_rule`): a
  _season rating_, a fresh Glicko-2 stream everyone starts at 1500 when the season
  begins, fed only by rated games of the season's perfs inside the window (default
  blitz + rapid). Standing score = `rating − 2·RD` (conservative: rewards skill and
  consistency, resists last-minute sniping). Alternative rule `points` ranks by arena
  tournament points. Ties: higher raw rating, then more wins, then earlier last game.
- **Eligibility** for the podium (all configurable): e-mail verified, ≥ 30 rated season
  games, ≥ 10 distinct opponents, account not banned or flagged, at least one game in the
  last 14 days of the season.
- **Anti-collusion in the score:** only the first 5 rated games per opponent pair count
  toward the season rating (further games are played and rated normally but do not move
  the season rating); standings show games and distinct opponents.
- **Finalist report** (owner-only): top 10 with games, distinct opponents, share of games
  against the most frequent opponent, rating gain per opponent, average move time and its
  variance, account age, IP/device overlap between finalists (hashed), PGN export for
  offline engine analysis. Actions: confirm, disqualify with reason (recorded), reorder
  by re-running the rule after exclusions.
- **Countdown correctness:** the server sends `ends_at` (UTC ms) and its own `now`; the
  client counts down using the offset so a wrong device clock cannot lie. The same for
  tournaments.
- **Trophies:** `trophy(user, season, rank 1-3)` plus tournament-winner trophies; shown on
  the profile, a podium page with share image, and the home page "previous champions".
- Acceptance: with a season ending in 2 minutes and 100 bots, the countdown hits zero within
  1 s of the server on every client, no new season game starts after it, standings freeze
  exactly once, the provisional podium equals an independent offline recomputation from the
  game table, and trophies are written exactly once on `final`.

## F5. Sponsors on the home page

- The home page shows sponsors grouped by tier (title, gold, silver, bronze), each with
  logo, name, short blurb and link. The owner's own brand is a sponsor with tier `title`.
- Sponsor fields: name, tier, logo (PNG/WebP/JPEG ≤ 512 KB, validated and re-encoded
  server-side; SVG rejected), link URL (https only), blurb (≤ 140 chars, en + vi), sort
  order, active window (`starts_at`/`ends_at`), `active`.
- Links go through `/r/{id}` (302 + click counter, `rel="sponsored noopener"`), so the
  owner can show sponsors their clicks; impressions are counted per page view in batches.
- Cached for 60 s; logos are content-hashed and served `immutable` through Cloudflare.
- Acceptance: adding a sponsor in the admin UI shows it on the home page within a minute;
  a deactivated or expired sponsor disappears; a click is counted once per second per IP at most.

## F6. Admin console (`/admin`, permission `admin`)

Seasons (create, edit before live, review finalists, disqualify, finalise), sponsors (CRUD,
upload, stats), tournaments (create, schedule templates), users (search, ban, restore,
verify), audit log of every admin action. Every mutation is audited with actor, time, diff.
