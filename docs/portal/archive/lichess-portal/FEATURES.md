# Product requirements (v1)

A multi-month **season**. Players play on Lichess in tournaments run by our Lichess team;
the portal shows the countdown, schedule, results and ranking, and at the end the top 3
receive trophies. The owner's brand and sponsors are on the home page.

## F1. Login with Lichess

- "Sign in with Lichess" (OAuth2 PKCE, no password, no client secret). Identity = the
  Lichess account. Session cookie `__Host-session`, `HttpOnly; Secure; SameSite=Lax`,
  server-side session row, 30-day sliding expiry, "sign out everywhere".
- Roles are ours: `player` (default), admin permissions assigned by the owner's allow-list
  keyed by `lichess_id` (lowercase, denied if the account is `disabled`) plus a second factor
  that is required for **every admin mutation and for reading finalist evidence**; passkey/TOTP
  enrolment needs a one-time code issued by the server CLI (`portal admin enrol <lichess_id>`).
  All admin routes live under `/admin/**` (see ARCHITECTURE §7).
- The player's Lichess token is revoked right after the identity read; `redirectTo` accepts
  same-origin paths only.
- Acceptance: sign in → reload keeps the session → sign out; a revoked or expired
  Lichess token never blocks reading public pages.

## F2. Join the season

- A signed-in player presses "Join season": the portal checks eligibility from Lichess data
  (account age, rated games, not `disabled` / `tosViolation`), records acceptance of the
  **Official Rules** (version + time; re-acceptance is required on a material rules change), and asks them to join our Lichess team; the organizer account's token
  accepts valid requests automatically (or the admin approves).
- Eligibility, rules and thresholds are per-season config (defaults: account ≥ 14 days,
  ≥ 20 rated games, rules accepted, Lichess account in good standing).
- No Turnstile in v1 (D-34): every registration requires a Lichess account that passes this
  eligibility, accepted rules and a per-user rate limit; Cloudflare rate rules protect `/auth/*`.
- Acceptance: a flagged account cannot join; a player who joins sees their status
  (`pending team approval` → `active`) without refreshing.

### F2a. Closed competition: only people registered through our site can play

Players still compete on Lichess, but a Lichess account alone is not enough: **the portal is the
gate**, and Lichess enforces it on every season tournament through three layers (all driven by the
same set of `active` participants):

1. **Team with approval**: tournaments require `conditions.teamMember` (our team); the team uses
   "join by request", and the organizer account accepts a request only if that Lichess username is
   an `active` season participant who registered on the portal (everyone else is declined).
2. **`conditions.allowList`** on prize-deciding events (swiss finals, invitational arenas): the list
   is generated from the active participants and refreshed through the tournament update/edit
   endpoint until the start.
3. **Private tournament + user-specific entry code** (optional, for events that must not be open on
   Lichess's public listing): the portal shows each participant a personal "Enter on Lichess" link
   and code after they join; codes are per user, so they cannot be shared.
   Season setting `registration`: `open` (anyone eligible may join through the site), `approval`
   (the admin approves each request) or `invite_only` (join only with an invitation link
   `/join/<code>`: single or multi-use, expiry, created and revoked in the admin console, hashed in
   the DB, usage audited). Lichess cannot know which link someone came from; identity is what is
   enforced (the OAuth-verified username), which is also what makes it safe.

- Acceptance: a Lichess user who never joined through the portal cannot enter a season tournament
  (team, allow-list or entry code each block them); revoking a participant removes them from the
  team and the next allow-list, and their results stop counting.

## F3. Competition finder

- Tournament list: upcoming, running, finished; filter by time control, format
  (arena/swiss), start date, rating bracket, "mine". Each shows countdown to start or end,
  players registered, and a one-click **"Play on Lichess"** deep link.
- "Next for you": the next tournament matching the player's rating bracket, with a countdown.
- A scheduler in the admin console creates tournaments on Lichess through the API with the
  **dedicated organizer account** (templates: recurring weekly blitz arena, rapid arena,
  monthly swiss final, rating-capped brackets), restricted by team membership and
  account-age/rated-game conditions. The official schedule is published. The console counts
  the 12-per-day creation quota and refuses in the UI before Lichess does. Tournaments
  created any other way are listed but score 0 (see F4).
- Acceptance: creating a tournament in the console creates it on Lichess and the list shows
  it within one sync cycle with a correct countdown.

## F4. Season ranking, results, trophies

- **Only tournaments created by the portal's organizer account count**
  (`created_by_portal`); manual or other leaders' team tournaments are shown but score 0.
- **Season points** = the sum of a player's best N counted tournament results (default best
  8), each converted by **final Lichess rank** with a points table (default 25, 18, 15, 12,
  10, 8, 6, 4, 2, 1 for ranks 1-10, participation point for anyone who played ≥ 1 game) and
  **field-size scaling**: points = `table[rank] × min(1, field / K)`, K = 30 (config). No points
  below a minimum field (default 8 active players with ≥ 1 game). Rank is Lichess's order among
  players with ≥ 1 game (never re-sorted by score: Lichess tie-breaks are opaque). Tournaments
  of different length weigh the same and volume farming is bounded.
- **Swiss decides the season**: swiss events carry a multiplier ≥ 1.5 (config); arenas count with
  field scaling and lower weight. Season events are created with `streakable=false` and
  (default) `berserkable=false`. At most 3 counted tournaments per ISO week (config).
- **Own exclusion**: `tosViolation`/`disabled` users are excluded at recompute time by us,
  never relying on Lichess re-ranking.
- **Rating-capped brackets**: a result counts only if the player's peak rating in that perf
  since season start (from `/api/user/{u}/rating-history`, snapshotted) ≤ cap; otherwise it is
  void and listed for review.
- **Ties** in the standings: points, more first places, more podiums, better average rank,
  lower user id (deterministic, never used for prizes).
- **Podium eligibility**: ≥ 4 counted tournaments (config) and ≥ 1 in the final month. Ties at
  the top 3: head-to-head in season events, then a Lichess playoff, else shared rank with the
  prize split stated in the rules.
- Standings page: rank, player, points, tournaments played, best results, Lichess
  ratings (read-only), flags. Every row links to a profile with results per tournament,
  rating charts and trophies. Tournament page: Lichess results as synced, and the points each
  player got.
- **Season boundaries**: a season tournament may be created only if its scheduled end (arena
  `startsAt + minutes`; swiss `startsAt + rounds × (estimated game time + roundInterval)`) ≤
  `ends_at` + 3 h cap. A tournament that Lichess cancels, terminates or delays past the cap
  scores 0 (stated in the rules). Gate: it counts if Lichess's `startsAt < ends_at`.
- **Season lifecycle**: `scheduled → live → closing → review → final`.
    - `live`: countdown to `ends_at` on the home page and in the header.
    - `closing`: no new season tournaments start; tournaments already started finish and
      count. Standings freeze (`frozen_at`) once, when the last season tournament is
      finished and re-synced.
    - `review`: provisional podium (labelled "provisional, subject to fair-play review") and
      a finalist report for the owner; `review_ends_at` ≥ last tournament finish + 7 days;
      "results in …" countdown. Standings are recomputed on every re-sync or flag change and the
      podium diff is audited. Appeals are open (F8). **Finalise is refused** unless, within the
      last hour, (a) every season tournament had a final re-sync and (b) the top 20 profiles
      were re-checked.
    - `final`: trophies awarded to the final top 3; podium page public; trophies on profiles.
      Revoking a trophy later is an audited action and never auto-promotes (the owner
      re-awards explicitly). A `podium_watch` job re-checks the top 3 daily for 180 days and
      alerts on flags; the rules allow revoking and reclaiming a prize in that period.
- **Disqualification** (owner, with a reason): the player is excluded and every tournament's
  ranks and points are recomputed without them (points are a pure function of per-tournament
  rank, so there is no rating history to repair). Lichess-flagged accounts are excluded
  automatically and listed for confirmation.
- **Finalist report** (owner only): top 10 with tournaments/games played, share of games
  against the most frequent opponent, repeated-pairing counts, average move time and its
  variance (from Lichess clocks), Lichess accuracy where analysed, account age, flags,
  opponent pairs with ≥ 3 games, games shorter than 10 moves or 30 s won by the same player,
  overlaps of portal-session /24 hashes per season (participants only, season salt, kept until
  the appeal window closes, disclosed in the privacy notice), common opponents,
  PGN export for offline engine analysis. An evidence snapshot is frozen at `frozen_at`
  and kept for the appeal window.
- **Countdown correctness**: `GET /api/time` (`no-store`) gives the offset (corrected by half
  the RTT); the offset never comes from HTML. The client counts down on the monotonic clock
  using that offset, never the device's wall clock, polls `/api/season/status` (`no-store` or
  `max-age=5`) every 30 s and at zero, and shows "closing…" at zero until the server's status
  says so. The countdown also exposes a static date text. Server side, no deadline uses a timer:
  the 1 s tick compares `Date.now()` with persisted deadlines (ARCHITECTURE §4).
- Acceptance: with a season ending in 2 minutes and a running mock Lichess, the countdown
  reaches zero within 1 s of the server on every client; standings freeze exactly once;
  the provisional podium equals an independent recomputation from the stored results,
  also after disqualifying a top-10 player; trophies are written once on `final`.

## F5. Sponsors on the home page

- Home page: season countdown, top-10 standings, podium of past champions, next
  tournaments, **sponsors grouped by tier** (title, gold, silver, bronze) with logo, name,
  short blurb (en + vi) and link. The owner's brand is a title sponsor.
- Sponsor fields: name, tier, logo (PNG/WebP/JPEG ≤ 1 MB, validated and re-encoded,
  SVG rejected), https link only, blurb, sort order, active window.
- Links go through `/r/{id}` (302, click count, `rel="sponsored noopener noreferrer"`).
  Impressions via `navigator.sendBeacon` to a `no-store` `/api/i` (aggregated in memory,
  flushed each minute, one per IP hash per day), reported to sponsors as estimates; `/r/{id}`
  is `no-store` and bypassed in Cloudflare cache rules; no third-party scripts.
- Acceptance: a new sponsor appears on the home page within a minute; an expired one
  disappears; a click is counted once per IP-hash per day.

## F6. Lichess sync (must always be visibly healthy)

- The portal mirrors what it needs from Lichess: team members, tournaments, results, games
  of finished tournaments, player flags and ratings. Details in ARCHITECTURE §4.
- Every page that shows Lichess data shows its age ("updated 12 s ago"); a stale banner
  appears when sync lag exceeds its threshold; Lichess being down never breaks the portal.
- Admin sync dashboard: last run per job, lag, errors, rate-limit pauses, "resync now",
  and a reconciliation check (our computed standings vs Lichess's own results).
- **Manual mode** when Lichess is unavailable to us (token revoked or rate-limited): the admin
  pastes tournament ids and results come from an anonymous low-rate fetch or an uploaded Lichess
  results export through the same zod parser (ARCHITECTURE §10).
- Acceptance: killing the Lichess connection for 30 minutes leaves the site up with a stale
  banner and catches up within two cycles after it returns, without duplicates.

## F7. Admin console (`/admin`)

Seasons (create, edit until live, review, disqualify, finalise), participants (approve,
remove, ban), tournaments (templates, create on Lichess, terminate), sponsors (CRUD, upload,
stats), sync dashboard, appeals, announcements, audit log. Every mutation is audited (actor,
time, diff) and needs step-up (F1).

## F8. Rules, appeals, communications

- **Appeals** form during review (deadline, status, audited decision, reply).
- **Rules versioning**: prospective changes only, changelog, re-acceptance on material change,
  the rules version is stored with each result.
- **Communications**: announcement banner plus pm-all through the outbox (rate limited,
  audited); the contact address is collected from finalists only, at review start.
- **Time zones**: every deadline shows local time plus the ICT/UTC offset; the rules state
  deadlines in ICT.
- **Forfeit**: a self-closed winner, or KYC not done within N days, forfeits; the owner
  re-awards explicitly.
- **Rules (legal) state**: Lichess is the platform and its fair-play decisions bind us; we
  disclaim Lichess outages; alt accounts mean disqualification of all linked accounts; one
  prize per natural person.
- **Independence**: footer "Independent event, not affiliated with or endorsed by Lichess.org";
  "Play on Lichess" is text only, no Lichess logo or trade dress. Before launch the owner emails
  Lichess an event description (DECISIONS, owner decisions).

## Out of scope for v1

Playing chess on our own site, our own ratings or clocks, chat, mobile apps, payments.

## F9. Live ranking while games are played

All games are played on Lichess; the portal shows the ranking **live** as results change there.

- **Live board per running tournament**: Lichess's top standing and player count refreshed every
  15 s, the full results every 60 s (`docs/portal/archive/lichess-portal/LICHESS.md`; running results can be briefly inconsistent,
  so everything live is labelled "tạm thời / live" and replaced by the authoritative standings once the
  tournament is finished and re-synced).
- **Live season standings**: the official standings (finished tournaments only) plus a clearly
  separate **projection** that adds the running tournaments at their current rank (provisional points,
  never written as official, never used for trophies). The home page and standings page show the
  projection with a LIVE badge, the player's own live rank and a "points if the tournament ended now" hint.
- **Delivery**: clients poll one small cached JSON endpoint (`/api/live/standings`, `public,
s-maxage=5`) every 10-15 s while the tab is visible (paused when hidden, backoff on errors), so
  1 000 viewers cost the origin about one request per 5 s; changes animate (rank slide, point count-up,
  no full re-render). Every number shows its age; the stale banner appears when the sync lag passes 3x
  its cadence.
- **Coverage**: every tournament of the season is discovered within a minute and starts live-tracking
  when Lichess reports it started; nothing is played off-Lichess, so every game of a season tournament is
  accounted for through the results and the games export after the finish.
- Acceptance (mock Lichess): a rank change on Lichess reaches the home page within 30 s; a 429 or an outage
  turns the badge to "stale" without errors; the live projection never differs from a recomputation of
  finished results plus current ranks; the official standings never change until finalisation.

### F5a. Sponsor details the admin can edit

Name, tier, logo, website link, blurb (vi + en), sort order, active window and an **optional money
amount** with a currency (VND default; USD, EUR) and a **"show amount publicly" switch** (off by
default: the amount is private business data unless the switch is on). The admin list shows totals by
currency; the public card shows the amount, formatted for the viewer's language, only when the switch is on.
Every change is audited (amount changes with before/after). Money amounts are informational: the portal never
handles payments.
