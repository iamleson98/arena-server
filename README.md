# arena-server

A season-long chess contest with cash prizes: a 10-week qualifier ladder at 5+3 in published
sessions, then a proctored 8-player round-robin final at 10+5. One repository, two services
that run as separate processes with separate SQLite databases:

- **Game server** (`crates/`, Rust): live games in memory in fixed shards, SQLite as journal and
  archive, WebSocket play with short-lived signed tickets, the spectator viewer and the public
  read API. The `arena` binary.
- **Website** (`web/`, SvelteKit 5, `adapter-node`, SQLite via Drizzle, UI from the `sui`
  submodule): sign-in (Google or email and password), play tickets, the board and game pages,
  countdown, standings, profiles, sponsors, admin and, at the end, the podium.

## Run

```bash
git submodule update --init                   # web/vendor/sui

# game server (from the repository root)
cargo build --release -p arena-server         # target/release/arena

# website (from web/)
cd web && bun install && cp .env.example .env && bun run db:migrate && bun run dev
bun run arena:dev -- --build                  # a local arena for the play pages, see web/README.md
```

Gates: `cargo fmt --all -- --check && cargo clippy --workspace --all-targets -- -D warnings &&
cargo test --workspace` at the root; `bun run format:check && bun run lint && bun run check &&
bun run test && bun run build` in `web/`.

## Docs

- System plan: [`docs/portal/PLATFORM-PLAN.md`](docs/portal/PLATFORM-PLAN.md); wire contract:
  [`docs/PROTOCOL.md`](docs/PROTOCOL.md); agents: [`AGENTS.md`](AGENTS.md).
- Game server: [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md),
  [`docs/DECISIONS.md`](docs/DECISIONS.md), [`docs/CAPACITY.md`](docs/CAPACITY.md),
  [`docs/RUNBOOK.md`](docs/RUNBOOK.md).
- Website: [`web/README.md`](web/README.md),
  [`docs/portal/FEATURES.md`](docs/portal/FEATURES.md),
  [`docs/portal/ARCHITECTURE.md`](docs/portal/ARCHITECTURE.md),
  [`docs/portal/DECISIONS.md`](docs/portal/DECISIONS.md),
  [`docs/portal/DESIGN.md`](docs/portal/DESIGN.md),
  [`docs/portal/RUNBOOK.md`](docs/portal/RUNBOOK.md),
  [`docs/portal/LAUNCH-CHECKLIST.md`](docs/portal/LAUNCH-CHECKLIST.md),
  [`docs/portal/OFFICIAL-RULES-DRAFT.md`](docs/portal/OFFICIAL-RULES-DRAFT.md),
  [`docs/portal/CAPACITY.md`](docs/portal/CAPACITY.md).

Status: build in progress, not ready for launch (`docs/portal/LAUNCH-CHECKLIST.md`). Capacity
numbers are estimates until a `CAPACITY.md` records a measurement.
