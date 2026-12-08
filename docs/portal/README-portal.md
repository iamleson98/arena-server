# Chess Arena

A season-long chess contest with cash prizes. Players sign in on this portal (Google or email
and password) and play on our own game server,
[`arena-server`](https://github.com/iamleson98/arena-server) (Rust): a 10-week qualifier ladder
at 5+3 in published sessions, then a proctored 8-player round-robin final at 10+5. The portal
shows the countdown, the games, standings, profiles, sponsors and, at the end, the podium.

One SvelteKit 5 full-stack app in `web/` (TypeScript, `adapter-node`), SQLite (Drizzle), UI from
the `sui` library.

- Plan of the pivot: [`docs/PLATFORM-PLAN.md`](docs/PLATFORM-PLAN.md).
- Requirements [`docs/FEATURES.md`](docs/FEATURES.md), design
  [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md), decisions
  [`docs/DECISIONS.md`](docs/DECISIONS.md), UI design [`docs/DESIGN.md`](docs/DESIGN.md).
- Running it: [`docs/RUNBOOK.md`](docs/RUNBOOK.md), launch
  [`docs/LAUNCH-CHECKLIST.md`](docs/LAUNCH-CHECKLIST.md), rules draft
  [`docs/OFFICIAL-RULES-DRAFT.md`](docs/OFFICIAL-RULES-DRAFT.md), measured numbers
  [`docs/CAPACITY.md`](docs/CAPACITY.md).
- Agents and the delegation model: [`AGENTS.md`](AGENTS.md).

Local run (from `web/`): `bun install`, then see `web/README.md`. Gates:
`bun run format:check && bun run lint && bun run check && bun run test && bun run build`.

Status: pivot in progress (December 2026). The code is still the Lichess-based portal (tag
`lichess-baseline`, design archived in `docs/archive/lichess-portal/`); the own-platform slices
are listed in `docs/PLATFORM-PLAN.md` §H. Not ready for launch: see
`docs/LAUNCH-CHECKLIST.md`.
