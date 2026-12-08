---
name: verifying-changes
description: Which gates and tests to run before reporting work done or committing, per area, and how to read the output.
---

# Verifying changes

Run the gates for every area you touched (web gates from `web/`, Rust gates from the repository
root); read the output; report what ran.

| Area | Narrow (agents) | Full gate (orchestrator, once per branch) |
|---|---|---|
| any web code | `bun run check` and `bun run test -- <file>` | `bun run format:check && bun run lint && bun run check && bun run test && bun run build` |
| `server/season` | `bun run test -- season` (includes fast-check properties) | same |
| `server/arena`, `server/sync` | `bun run test -- sync arena` (fixtures, fake timers) | same + `bun run test:e2e` sync scenario + Opus diff review |
| board, play socket | `bun run test -- board` | same + e2e against the arena binary (`--dev-memory-journal`) |
| `server/auth`, admin | `bun run test -- auth` | same + e2e login/step-up + Opus diff review |
| UI pages | `bun run check` + component test | + Playwright flow + screenshots in the in-app browser at 375 px and 1280 px |
| game server (`crates/`) | `cargo test -p <crate>` | `cargo fmt --all -- --check && cargo clippy --workspace --all-targets -- -D warnings && cargo test --workspace` |

- Pipe long output through `tail -40` or `rg`.
- A failing or skipped gate is reported as failing or skipped, never as passing.
- Performance or capacity claims need numbers recorded in `docs/CAPACITY.md` (game server) or
  `docs/portal/CAPACITY.md` (website).
