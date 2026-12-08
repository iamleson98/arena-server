# Design review 3 (Opus, hybrid design): decisions and doc change list

All findings ACCEPTED unless noted. The target docs are FEATURES.md (F), ARCHITECTURE.md (A),
LICHESS.md (L), DECISIONS.md (D). Apply every row; keep the docs the source of truth.

## Scoring and fairness (F4, D-07)

1. **Only tournaments created by the portal's organizer account count** (`created_by_portal`); manual
   or other leaders' team tournaments are shown but score 0. Official schedule is published.
2. **Field-size scaling**: points = `table[rank] × min(1, field / K)`, K = 30 (config); no points
   below a minimum field (default 8 active players with ≥ 1 game). Rank is taken from Lichess's order
   among players with ≥ 1 game (never re-sort by score: Lichess tie-breaks are opaque).
3. **Swiss decides the season**: swiss events carry multiplier ≥ 1.5 (config); arenas count with
   field scaling and lower weight. Season events are created with `streakable=false` and (default)
   `berserkable=false`. Cap counted tournaments per ISO week (default 3).
4. **Own exclusion** of `tosViolation`/`disabled` users at recompute time; never rely on Lichess
   re-ranking.
5. **Rating-capped brackets**: a result in a capped bracket counts only if the player's peak rating in
   that perf since season start (from `/api/user/{u}/rating-history`, snapshotted) ≤ cap; otherwise void
   and listed for review. Add L open item: semantics of `maxRating`.
6. **Podium eligibility**: ≥ 4 counted tournaments (config) and ≥ 1 in the final month; ties at the
   top 3: head-to-head in season events, then a Lichess playoff, else shared rank with the prize split
   stated in the rules. Replace the "earlier join time" tie-break with: points, more first places,
   more podiums, better average rank, lower user id (deterministic, never used for prizes).
7. **Finalist report adds**: opponent pairs with ≥ 3 games, games shorter than 10 moves or 30 s won by
   the same player, per-season set of portal-session /24 hashes overlaps (participants only, season salt,
   kept until the appeal window closes, disclosed in the privacy notice), common opponents.

## Season lifecycle and boundaries (F4, A §4-5)

8. A season tournament may be created only if its scheduled end (arena `startsAt + minutes`; swiss
   `startsAt + rounds × (estimated game time + roundInterval)`) ≤ `ends_at` + 3 h cap. A tournament that
   Lichess cancels, terminates or delays past the cap scores 0 (stated in the rules). Gate: counts if
   Lichess's `startsAt < ends_at`.
9. `review_ends_at` ≥ last tournament finish + 7 days. During review recompute standings on every
   re-sync or flag change and audit the podium diff. **Finalise is refused** unless within the last hour
   (a) every season tournament had a final re-sync and (b) the top 20 profiles were re-checked.
10. After `final`, a `podium_watch` job re-checks the top 3 daily for 180 days and alerts on flags;
    the rules allow revoking and reclaiming a prize in that period. Revoke never auto-promotes (D-11).
11. **No deadline uses a timer.** The 1 s tick compares `Date.now()` with persisted deadlines
    (`season.ends_at`, job `next_run_at`); `setTimeout` is only for sub-minute delays (Node caps at
    2^31-1 ms ≈ 24.8 days). Transitions are compare-and-set UPDATEs. Test: a fake clock jumping past a
    deadline. Replace D-10 accordingly (re-sync schedule stays, plus own exclusion and podium watch).

## Sync engine (A §4)

12. Process lock = exclusive `flock` on a pidfile (a second instance refuses to start); keep `sync_run`
    for history; drop lease rows. Side effects after a transition (pm-all, Cloudflare purge, e-mail) go
    through an **outbox** table written in the same transaction and processed idempotently by dedupe key.
13. better-sqlite3 is synchronous: every request/job step < ~20 ms, expose event-loop lag; run
    `VACUUM INTO` and any full-season recompute in a `worker_thread` with its own connection.
14. Lane priorities: organizer actions > finalize > live > profiles > games export; games exports are
    resumable per tournament (cursor) and run only when the lane is idle. Count the 12-per-day creation
    quota in `sync_state` and refuse in the UI first. Team membership: track from accepted requests and
    `/api/team/of/{u}` beyond the 5 000-member listing limit.
15. Organizer idempotency: embed `[sa:<ULID>]` in the tournament `description`; before any retry scan the
    team's list for that marker (not name+startsAt).

## Auth, admin, security (A §7, F1, F7)

16. **Dedicated organizer Lichess account** (team leader, scopes limited to tournament and join-request
    handling; no pm-all or kick unless needed), not the owner's personal account. Document the key-not-in-backup rule.
17. Admin allow-list keyed by `lichess_id` (lowercase), denied if `disabled`. **Step-up on every admin
    mutation and on reading finalist evidence**. Passkey/TOTP enrolment needs a one-time code issued by a
    server CLI (`portal admin enrol <lichess_id>`). All admin routes live under `/admin/**` (no `/api/admin`
    elsewhere) and Cloudflare Access covers all of it.
18. OAuth: revoke the player token (`DELETE /api/token`) right after `/api/account`; `state`+verifier in a
    `__Host-` cookie, `SameSite=Lax`, 10-min TTL, single use; `redirectTo` same-origin paths only (starts
    with `/`, not `//` or `\`); scrub `code`/`state` from logs. Session cookie `SameSite=Lax` everywhere.
19. SvelteKit: JSON `+server.ts` POST/PUT/DELETE need our own Origin check in `hooks.server.ts` (built-in
    CSRF covers forms only); `ORIGIN=https://<domain>`; **commit to cloudflared** with `HOST=127.0.0.1`,
    no public port, `ADDRESS_HEADER=CF-Connecting-IP`; `BODY_SIZE_LIMIT=1M` (or raised only on the upload
    route); graceful shutdown (stop the tick, abort the in-flight stream at the last committed line,
    `SHUTDOWN_TIMEOUT`, close the DB). Sponsor images decoded with `sharp` (`limitInputPixels`,
    `animated:false`, `failOn:'warning'`).

## Caching and countdown (A §6, F4, F5)

20. `GET /api/time` (`no-store`) gives the offset (corrected by half the RTT); the offset never comes from
    HTML. The client polls `/api/season/status` (`no-store` or `max-age=5`) every 30 s and at zero.
21. On every transition, DQ or finalise, purge affected URLs through the Cloudflare API (purge by URL) from
    the outbox. Anonymous HTML never emits `Set-Cookie`; **locale is in the path** (`/en/...`), not a
    cookie or `Accept-Language`; personal bits (my rank, signed-in header) load client-side from
    `/api/me` (`no-store`) so one HTML page is cacheable for everyone.
22. Sponsor impressions via `navigator.sendBeacon` to a `no-store` `/api/i` (aggregated in memory, flushed
    each minute, one per IP hash per day), reported as estimates; `/r/{id}` is `no-store` and bypassed in
    Cloudflare cache rules.

## Depending on Lichess (L, D-01, D-16, F)

23. Before launch the owner reads Lichess terms/FAQ and **emails Lichess an event description** (prizes,
    sponsors, API use, team); a written reply is the main risk control. No Lichess logo or trade dress;
    footer "Independent event, not affiliated with or endorsed by Lichess.org"; use "Play on Lichess" text.
24. Fallback ladder: (a) token revoked/rate-limited → **manual mode**: admin pastes tournament ids,
    results fetched anonymously at low rate or an uploaded Lichess results export goes through the same zod
    parser; (b) a second team-leader account kept ready; (c) prize events disallowed → keep portal and
    season under neutral names, or move play to the archived own platform (months of work; say so in D-16).
    Nightly read-only contract test against live Lichess.

## Product gaps (F)

25. **Appeals** form during review (deadline, status, audited decision, reply). **Rules versioning**:
    prospective changes only, changelog, re-acceptance on material change, rules version stored with each
    result. **Communications**: announcement banner + pm-all through the outbox (rate limited, audited);
    contact address collected from finalists only at review start. **Time zones**: every deadline shows
    local time plus ICT/UTC offset; rules state deadlines in ICT. **Self-closed winner** or KYC not done
    within N days forfeits; owner re-awards explicitly. Countdown also exposes a static date text.
26. Rules (legal) add: Lichess is the platform and its fair-play decisions bind us; we disclaim Lichess
    outages; alt accounts mean disqualification of all linked accounts; one prize per natural person.
