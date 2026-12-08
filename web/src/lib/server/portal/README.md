# server/portal (read models)

Pure database reads for the pages: `import { getHome, ... } from '#lib/server/portal/index.js'`
(routes; relative `.ts` imports inside `server/`). The types in `types.ts` are the contract and are
JSON-safe (numbers, strings, booleans, arrays, null; UTC ms). Each model has `serverNow`; pass `now`
as the last argument (default `Date.now()`). Nothing here calls Lichess, reads a session or writes.
Points are an exact numerator over `pointsDen` plus the display number. Public models carry Lichess
public data only (no private sponsor amount, session id or hash, removal reason, flag note, appeal text).
Admin models are read only: the caller enforces auth and step-up.

## Public

| Function                                                                                                                  | Returns                                                                                                                                                                                                                                                                        |
| ------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `getSeasonBanner(db, now, seasonId?)`                                                                                     | `SeasonBanner`: season, `progress` 0-1, `countdown {label, target}` (labels `starts_in ends_in closing results_in final`)                                                                                                                                                      |
| `getHome(db, now)`                                                                                                        | `HomeModel`: banner, `podiumPreview` (final trophies, else live/official top 3, `provisional`), `topRows` (10 `RankedPlayer`: live rank + `rankDelta` while a projection exists), `nextTournaments` (running first, max 6), sponsors, announcements, champions, counts, `data` |
| `getStandings(db, {seasonId?, band?, q?, page?, pageSize<=100})`                                                          | `StandingsModel`: official rows + `projection` columns, `bandRank` (window over the official order), bands with counts, `live`, `paging`, `data`                                                                                                                               |
| `getTournamentList(db, {seasonId?, status: upcoming\|running\|finished\|cancelled\|all, perf?, kind?, page?, pageSize?})` | `TournamentListModel`: cards (url, clock, players, `scores`), phase counts, perfs                                                                                                                                                                                              |
| `getTournament(db, idOrLichessId, {page?, pageSize?})`                                                                    | `TournamentModel`: Lichess rows as mirrored (`final`, never re-sorted), `pointsNum/points/counted/notCountedReason` from the official breakdown (null while running), condition keys, `resultsFetchedAt`                                                                       |
| `getPlayer(db, idOrUsername)`                                                                                             | `PlayerModel` or null (only active participants and trophy holders): public ratings, band, season rank/points, `results` per tournament (counted or why not), trophies                                                                                                         |
| `getRules(db, version?)`, `getChampions(db)`                                                                              | `RulesModel` (versions in force only), `ChampionsModel`                                                                                                                                                                                                                        |

`DataAge` (every model with Lichess data): `stale`, `lagMs`, `lanePausedUntil`, standings and live `computedAt`.
The client highlights its own row (no `me` here: public models are cacheable).

## Admin

`adminDashboard`, `adminParticipants({seasonId, status?, q?, page?})`, `adminTournaments(db, seasonId)` (mirror + organizer
intent + open creations), `adminAudit({page?, actor?, action?})` (`hasMore`, no total), `adminFlagReports`, `adminSyncDashboard`
(health, last runs per job, reconciliation issues), `adminFinalistReport(db, seasonId)` (top 10 + `finalistStats` from stored
games and session-net overlaps; gate it behind step-up). `verifyAuditChain(db)` walks the hash chain in async chunks
(`verifyAuditChunk`: 500 rows) and returns `{ok, checked, lastSeq}` or `{ok:false, badSeq, reason}`. Sponsors: `sponsors/service`.

## Notes

- `rankDelta` is the live rank against the last official computation (`officialRank - rank`), not "since yesterday":
  no previous standing is stored (`storeStandings` replaces the rows).
- Tournament player counts are mirrored result rows (0 before the first fetch); Lichess's `nbPlayers` is not stored.
- Indexes used: `season_standing` PK and rank index, `tournament_season_idx`, `tournament_result` PK, `trophy`/`team_member`/
  `flag_report`/`session` indexes, `audit_log` PK and `(action, at)`. An audit `actor` filter scans in `seq` order.

## Measured (`bun run test:perf`, 600 players x 16 tournaments, 4 800 games, 5 000 audit rows; median of 5, ms)

banner 0.1, home 1.1, standings page 2.0 (band + search 2.0), tournament list 0.6, tournament 100 results 2.0,
player 0.6, rules 0.1, champions 0.1, admin dashboard 1.6, participants 0.5, tournaments 1.8, audit page 0.2,
audit chain chunk of 500 rows 1.4, flag reports 0.1, sync dashboard 2.4, finalist report 2.0. Budget asserted: 20 each.
