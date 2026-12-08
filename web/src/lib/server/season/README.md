# server/season (pure)

No DB, clock, randomness or I/O; times are UTC ms and `now` is a parameter. Nothing throws:
scoring returns `Result` (`{ok:false, errors}`), the rest return typed decisions. Import `index.ts`.

- Points are exact integers: `pointsNum` over `Standings.pointsDen` (= K x 1000);
  `displayPoints(num, den)` is the only division. Weights live on a per-mille grid and the config
  weights (`swissMultiplier`, `arenaWeight`) are the only multiplier source.
- `seasonStandings({config, season, tournaments, results, participants, exclusions})` ->
  `Result<Standings>` (`rows` with full `breakdown` + `reason`, `excluded`, per-tournament summary).
  A tournament scores only if portal-created, finished, `finalized`, finished by `ends_at` +
  `closingCapMs` (`past_closing_cap`), started inside the season and field >= minField.
- Field = played results of participants ever accepted (active, dq, removed; never pending),
  counted before exclusions; `fieldOverride` (frozen at the final sync) wins. Excluded or voided
  users only close ranks up. Capped brackets use the peak over [season start, tournament start]
  from `ratingHistory` (include the rating at season start); no history -> `bracket_pending`: the
  slot is kept, 0 points, finalise blocked. Duplicate Lichess ranks in a final tournament are errors.
- Weeks start Monday 00:00 ICT (`weekOffsetMs` +7 h, Vietnam has no DST); best-N after weekly cap.
  `canCreateTournament(season, plan, scheduledStartsAt)` enforces end <= ends_at + cap and
  <= weeklyCap per week; the creation-time cap is what really bounds volume.
- `podium(standings, config, season, {games?, playoff?})`: eligibility (>= minCounted, final-month
  _activity_ = any ranked entry), then top 3. Points ties go to `headToHead` (mini-league over
  counted-tournament games), then the optional `playoff` callback; what stays tied is in `ties`.
- Lifecycle: `nextTransition(state, facts, now)` (auto steps only; from `ends_at` + cap anything
  not finished in time is void-settled; finished-in-cap tournaments still need their re-sync),
  `applyTransition` (never `review -> final`), `finalise(state, facts, podium, now, resolution?)`
  -> `already_final | blocked(reasons) | ok`; unresolved ties need an audited `PodiumResolution`.
- `liveProjection({...scoring input, now})` -> `official` (final results only) + `ProjectedStandingRow`s
  (`officialPointsNum`, `pointsIfEndedNowNum`, `provisional` entries: running or not yet final).
  Not a `StandingRow`, so it cannot reach `podium`/`finalise`. Store only in `season_live`.
- `joinEligibility`, `finalistStats` as before (see types).
- Bands (`bands.ts`): `assignBand(peak, config.bands)` is total and monotone; `bandStandings` re-ranks the
  OFFICIAL rows of one band (overall standings untouched); `mostImproved` ranks rating gain since joining.

Integration: `tournament_result` gains `games_played` (played = games_played > 0); trophies may be
shared (`shared` flag); the loader must build lifecycle facts with the same predicates as scoring
(`finishedPastCap`) and pass the CURRENT top-20 ids + `profileCheckedAt`.
