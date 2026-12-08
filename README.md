# chess-arena

A season-long chess competition portal. Players compete in tournaments on Lichess (run by our
Lichess team); this app mirrors the results through the Lichess API and shows the countdown,
schedule, live and official standings, rating bands, player profiles, sponsors and the top-3
trophies. The owner manages everything (seasons, tournaments, sponsors, appeals, review and
finalising) from a protected admin console.

- One SvelteKit 5 full-stack app (`web/`), SQLite, UI from [`sui`](https://github.com/iamleson98/sui).
- Requirements [`docs/FEATURES.md`](docs/FEATURES.md), design [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md),
  Lichess API facts [`docs/LICHESS.md`](docs/LICHESS.md), decisions [`docs/DECISIONS.md`](docs/DECISIONS.md),
  UI design [`docs/DESIGN.md`](docs/DESIGN.md) (+ [mockup](docs/design/mockup/index.html)).
- Running it for real: [`docs/RUNBOOK.md`](docs/RUNBOOK.md), launch steps
  [`docs/LAUNCH-CHECKLIST.md`](docs/LAUNCH-CHECKLIST.md), Official Rules draft
  [`docs/OFFICIAL-RULES-DRAFT.md`](docs/OFFICIAL-RULES-DRAFT.md), measured numbers
  [`docs/CAPACITY.md`](docs/CAPACITY.md).
- Agents and the delegation model: [`AGENTS.md`](AGENTS.md).

Local run with demo data (from `web/`): `bun install`, `bun run seed:demo`, then see `web/README.md`.
Gates: `bun run format:check && bun run lint && bun run check && bun run test && bun run build`,
browser tests `bun run test:e2e` (needs port 4173 free).

Status: built and verified locally (unit, integration, simulated season, browser tests). Not yet
verified against the real Lichess, Cloudflare and a real server: see the open items in
`docs/LAUNCH-CHECKLIST.md` and `docs/LICHESS.md`. The earlier own-platform design is archived in
`docs/archive/own-platform/`.
