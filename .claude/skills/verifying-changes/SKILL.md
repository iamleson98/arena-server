---
name: verifying-changes
description: Which gates and tests to run before reporting work done or committing, per area, and how to read the output.
---

# Verifying changes

Run the gates for every area you touched (from `web/`); read the output; report what ran.

| Area | Narrow (agents) | Full gate (orchestrator, once per branch) |
|---|---|---|
| any web code | `bun run check` and `bun run test -- <file>` | `bun run format:check && bun run lint && bun run check && bun run test && bun run build` |
| `server/season` | `bun run test -- season` (includes fast-check properties) | same |
| `server/lichess`, `server/sync` | `bun run test -- sync lichess` (mock server, fake timers) | same + `bun run test:e2e` sync scenario |
| `server/auth`, admin | `bun run test -- auth` | same + e2e login/step-up + Opus diff review |
| UI pages | `bun run check` + component test | + Playwright flow + screenshots in the in-app browser at 375 px and 1280 px |

- Pipe long output through `tail -40` or `rg`.
- A failing or skipped gate is reported as failing or skipped, never as passing.
- Performance or capacity claims need numbers recorded in `docs/`.
