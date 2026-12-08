# Archive: the Lichess-based portal (superseded 2026-12-08)

These documents describe the first design, in which players played on Lichess and the portal
mirrored the results through the Lichess API. It is superseded by `docs/portal/PLATFORM-PLAN.md`: the
portal is now the front end of our own game server, `arena-server`. Do not build from these files.
The code of that design is in git at tag `lichess-baseline`.

| File | What it was |
|---|---|
| `LICHESS.md` | Lichess API facts, limits and open items |
| `FEATURES.md` | v1 requirements of the Lichess portal (F1-F9) |
| `ARCHITECTURE.md` | design of the Lichess portal: sync engine, points-table scoring, manual mode |
| `LAUNCH-CHECKLIST.md` | launch steps, including the Lichess terms, organizer account and team |
| `OFFICIAL-RULES-DRAFT.md` | rules draft v0.1 with the Lichess clauses |
| `REVIEW-3.md` | Opus design review 3 of the hybrid design |
| `RUNBOOK-lichess.md` | runbook sections for the Lichess side and manual mode |

Decisions D-01 to D-34 stay in `docs/portal/DECISIONS.md`, each marked when superseded.
