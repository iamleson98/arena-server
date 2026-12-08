# AGENTS.md

Instructions for coding agents working in this repository. Humans start at `README.md`.
Plan: `docs/PLATFORM-PLAN.md`. Requirements: `docs/FEATURES.md`. Design:
`docs/ARCHITECTURE.md`. Decisions: `docs/DECISIONS.md` (D-35 onwards for the pivot). Wire
contract: arena-server `docs/PROTOCOL.md` (§5 sockets and tickets, §6 admin REST, §8 public
HTTP). Archived designs, do not build from them: `docs/archive/lichess-portal/` (the
Lichess-based portal) and `docs/archive/own-platform/` (an older own-platform design).

## What this is

A season-long chess contest with cash prizes, in **two repositories**:

- **chess-arena** (this repo, public): the portal. Accounts (Google and email + password),
  play tickets, the board and game pages, contest config, standings, final-stage scoring,
  fair play, bans, KYC, prizes, sponsors, admin. One SvelteKit 5 full-stack app (TypeScript,
  `adapter-node`), SQLite (Drizzle), UI from the `sui` library.
- **arena-server** (`github.com/iamleson98/arena-server`, Rust): plays the games, keeps clocks
  and ratings, folds the season ladder, serves `/ws`, `/watch`, `/pub/v1` publicly and
  `/api/v1` to the portal on loopback.

| Path | What it is | Agent notes |
|---|---|---|
| `web/` | the whole portal (SvelteKit) | read `web/AGENTS.md` and the matching skill |
| `web/src/lib/server/arena/` | typed arena REST client, zod schemas, one request lane | skill `arena-sync`; never called from a route or load |
| `web/src/lib/server/sync/` | scheduler, outbox, feed mirror, standings mirror, ban reconciler, health | skill `arena-sync` |
| `web/src/lib/server/season/` | pure lifecycle, final eligibility filter, round robin, tie-breaks, podium, finalist stats | skill `season-scoring`; no I/O |
| `web/src/lib/server/auth/` | OIDC PKCE, passwords, email tokens, sessions, roles, admin step-up | security-sensitive: Opus reviews the diff |
| `web/src/lib/server/ticket/` | PASETO v4.public ticket signer, `/api/play/ticket` | security-sensitive: Opus reviews the diff |
| `web/src/lib/features/board/` | board, socket client, game logic | no `$app` imports (embeddable); socket state machine reviewed by Opus |
| `web/vendor/sui` | git submodule, component library | never edit; changes land upstream, then a submodule bump |
| `deploy/` | systemd, cloudflared, backup, release script | owner runs releases by hand |

## Non-negotiable rules

- Quality over speed. Complete, tested, consistent. No TODO stubs, no dead or
  commented-out code.
- **Arena boundary:** pages and loads never call arena REST; they read the SQLite mirror. The
  browser talks to arena only over `/ws`, `/watch` and `/pub/v1`. Only `server/sync` and admin
  actions use `/api/v1`, through `server/arena` and its single request lane; the API key is read
  from a file and never reaches a log or the client bundle.
- **One source for each number:** the ladder rating comes from arena-core's season fold (arena
  D-56); the portal mirrors it, stores a snapshot hash at freeze, and computes only the final
  stage's scores, tie-breaks and podium, by pure functions in `server/season`. Never edited by
  hand and never computed in a route.
- Every arena response is parsed with zod at the boundary; unknown fields are ignored, a bad
  item fails that item and is counted, never crashes a job.
- Every sync job is idempotent (the feed by `seq`), resumable and safe to run twice; every
  state transition is a compare-and-set inside one transaction.
- **Tickets** are issued only by `POST /api/play/ticket` (session + CSRF, rate limited, refused
  for banned users and users without accepted rules), live 30 s, and travel in the first WS
  frame: never in a URL or a log.
- **Passwords** are hashed with `node:crypto` scrypt and never logged; **email tokens** (verify,
  reset) are single use, short lived and stored hashed.
- Security: no secret, token, ticket, password, session id, OAuth code or raw IP in logs, URLs
  or the client bundle; third-party tokens are never stored; admin mutations (bans included)
  are audited in the same transaction; `{@html}` is banned; sponsor input is validated as
  described in ARCHITECTURE §7.
- Use sui components (`#lib/sui/*`, `#lib/components/ui/*`) before writing custom markup;
  never edit `vendor/`. Forms: zod schema + `createSuiForm` + `SuiForm` + `suiEnhance`.
- Every user-facing string exists in both languages (`src/lib/i18n/locales/vi.ts` and `en.ts`);
  Vietnamese at the root, English under `/en`.
- Every query renders loading (skeleton), error (with retry), empty and data states.
- Time: store UTC ms; countdowns and game clocks use the server offset and the monotonic clock;
  never trust the device clock for a deadline.
- Licences: the repo is public; no GPL code in the portal (no chessground); `chess.js` pinned.
- Lean infrastructure: no new service (Redis, queue, search) without the owner's agreement.
- Pin dependencies to exact versions; verify an upgrade by running it.
- Performance and capacity claims need a measurement; record it in `docs/`.

## Verifying changes

Per-area gates: `.claude/skills/verifying-changes/SKILL.md`. Summary (from `web/`):

```bash
bun run format:check && bun run lint && bun run check && bun run test && bun run build
bun run test:e2e        # playwright against the arena binary (--dev-memory-journal)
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
| `arena-sync` | touching the arena client, sync jobs (feed, standings, bans), fixtures |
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
