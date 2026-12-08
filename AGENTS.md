# AGENTS.md

Instructions for coding agents working in this repository. Humans start at `README.md`.
Requirements: `docs/FEATURES.md`. Design: `docs/ARCHITECTURE.md`. Lichess API facts:
`docs/LICHESS.md`. Decisions: `docs/DECISIONS.md`. The earlier own-platform design is
archived in `docs/archive/own-platform/` (do not build from it).

## What this is

A season-long chess competition portal. Players play tournaments on **Lichess** (run by our
Lichess team); the portal mirrors results through the Lichess API and shows the countdown,
schedule, standings, profiles, sponsors and, at the end, the top-3 trophies. One SvelteKit 5
full-stack app (TypeScript, `adapter-node`), SQLite (Drizzle), UI from the `sui` library.

| Path | What it is | Agent notes |
|---|---|---|
| `web/` | the whole app (SvelteKit) | read `web/AGENTS.md` once it exists, and the matching skill |
| `web/src/lib/server/lichess/` | typed Lichess client, response schemas, fixtures | skill `lichess-sync`; never call Lichess from a route or load function |
| `web/src/lib/server/sync/` | scheduler, jobs, rate-limit lane, health | skill `lichess-sync` |
| `web/src/lib/server/season/` | pure scoring, lifecycle, eligibility, finalist stats | skill `season-scoring`; no I/O |
| `web/src/lib/server/auth/` | OAuth PKCE, sessions, roles, admin step-up | security-sensitive: Opus reviews the diff |
| `web/vendor/sui` | git submodule, component library | never edit; changes land upstream, then a submodule bump |
| `deploy/` | systemd, cloudflared, backup, release script | owner runs releases by hand |

## Non-negotiable rules

- Quality over speed. Complete, tested, consistent. No TODO stubs, no dead or
  commented-out code.
- Pages never call Lichess: they read the SQLite mirror. Only `server/sync` and the
  organizer actions call `server/lichess`, through its single request lane. The one sanctioned
  exception is the sign-in exchange in `server/auth` (token, `/api/account`, token revoke):
  it needs the player's own code, not the organizer token, so it cannot go through the lane;
  it is capped (2 in flight), refused while the lane is paused and reports a 429 into that pause.
- Every derived number (standings, podium) is recomputed from the mirror by pure
  functions in `server/season`; never edited by hand and never computed in a route.
- Every Lichess response is parsed with zod at the boundary; unknown fields are ignored,
  missing required fields fail that item and are counted, never crash a job.
- Every sync job is idempotent, resumable and safe to run twice; every state transition is a
  compare-and-set inside one transaction.
- Security: no secret, token, session id, OAuth code or raw IP in logs, URLs or the client
  bundle; player tokens are never stored; admin mutations are audited in the same transaction;
  `{@html}` is banned; sponsor input is validated as described in ARCHITECTURE §7.
- Use sui components (`#lib/sui/*`, `#lib/components/ui/*`) before writing custom markup;
  never edit `vendor/`. Forms: zod schema + `createSuiForm` + `SuiForm` + `suiEnhance`.
- Every user-facing string exists in both languages (`src/lib/i18n/locales/vi.ts` and `en.ts`).
- Every query renders loading (skeleton), error (with retry), empty and data states.
- Time: store UTC ms; countdowns use the server offset and the monotonic clock; never trust
  the device clock for a deadline.
- Lean infrastructure: no new service (Redis, queue, search) without the owner's agreement.
- Pin dependencies to exact versions; verify an upgrade by running it.
- Performance and capacity claims need a measurement; record it in `docs/`.

## Verifying changes

Per-area gates: `.claude/skills/verifying-changes/SKILL.md`. Summary (from `web/`):

```bash
bun run format:check && bun run lint && bun run check && bun run test && bun run build
bun run test:e2e        # playwright against the mock Lichess server
```

## Git

- Branch from `main` (`feat/…`, `fix/…`); never commit to `main` directly from an agent
  session. Conventional Commits `type(scope): summary`, scopes `web`, `sync`, `season`,
  `auth`, `admin`, `deploy`, `docs`. One logical change per commit, each building and
  passing its tests. Stage explicit paths, never `git add -A`.
- Agents (implementors) do not commit; the orchestrator commits after review.

## Skills (task procedures)

| Skill | Use when |
|---|---|
| `lichess-sync` | touching the Lichess client, sync jobs, the mock server, fixtures |
| `season-scoring` | touching scoring, lifecycle, eligibility, finalist stats |
| `building-web-features` | adding pages, components, forms, loads, i18n |
| `verifying-changes` | before every commit: which gates to run |

## Delegation working model

Goal: clean, complete solutions at the lowest token cost. The orchestrating session (the
one talking to the owner) plans, briefs, reviews and runs the final gates; subagents do
bounded work. Role files live in `.claude/agents/<name>.md`; their `model:` line is only
a default, and the `model` and `effort` passed when starting an agent win.

| Agent | Use when |
|---|---|
| `implementor` | carrying out an agreed plan (code, tests, narrow gates); does not commit. Sonnet |
| `advisor` | the plan before risky work (auth, sync, season rules, prize integrity, security, deploy) and the review of its diff afterwards: read-only, one recommendation or one findings list. Opus, high |
| `doc-researcher` | external library or product documentation, version lookups: read-only, short sourced summary. Haiku, low |
| `Explore` / haiku | read-only searches over the repo |

Rules:

1. **Do it yourself** when it is a question or a few edits.
2. **Brief precisely, once.** Name the files, the contract (types, docs sections), the
   rules, the narrow gates, "do not commit" and what "done" is. Point at the design doc
   instead of repeating it.
3. **One agent per independent slice;** never two on the same files. Slices touching
   disjoint directories (`server/sync` and `server/season`) may run in parallel once the
   shared types are frozen.
4. **Strict split by job; tokens come first.** Deciding correctness (advice before risky
   work, review after it, diagnosing a bug with no known cause) gets Opus at high. Producing
   code from a settled plan gets Sonnet at medium (low for mechanical UI, copy and style;
   high for sync/concurrency; xhigh only for auth). Risky work runs advise (Opus) →
   implement (Sonnet) → review (Opus, on the diff only); low-risk work skips advisor and
   review: the orchestrator reviews. Haiku does documentation and version research. Say
   the pick in one line.
5. **Gates:** agents run only narrow tests; the orchestrator runs the full gates once per
   branch.
6. **Review** the diff (`git diff --stat` plus targeted reads), not whole files. One review
   round unless something critical shows up.
7. **Corrections go in one message** (`SendMessage`), batched.
8. **Do not idle on an agent:** prepare the next step. Ask the owner only when the answer
   hinges on a product decision, a licence or a new service.
9. **Agents report briefly:** what changed, what was verified, what was not. Every brief says
   token saving is a priority: short tool output, no re-reading of docs, heavy tests no more
   often than the claim needs.
10. **Address the right agent.** Keep a note of each agent's id and job; a message to the
    wrong agent wastes its context.

## Working efficiently (tokens)

- Search (`rg`) before reading; read ranges. Skip `node_modules/`, `web/build/`,
  `.svelte-kit/`, `web/vendor/sui/` (read only the component you use), logs.
- Load a skill only when its task applies. Pipe long output through `tail`/`rg`.
- Run the narrowest test that proves the change, then the area gate once.

## Thinking effort per task

| Level | Tasks |
|---|---|
| `low` | lookups, git chores, renames, copy and i18n strings, styling |
| `medium` | a feature with a clear plan, tests, docs, UI pages, reading a report |
| `high` | design (sync, scoring, schema), a bug with no known cause, concurrency, migrations |
| `xhigh` | auth and sessions, admin step-up, security review, a production deploy |

Never use `max` or `ultra`; start lower when unsure. A subagent gets the table's level for
its task, not the session's.
