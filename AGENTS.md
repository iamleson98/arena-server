# AGENTS.md

Instructions for coding agents in this repository. Design: `docs/ARCHITECTURE.md`;
decisions: `docs/DECISIONS.md`. Measured numbers go to `docs/CAPACITY.md`.

## What this is

A standalone Rust live-chess game server: games in memory in fixed shards, SQLite as journal and
archive, WebSocket play, identity from signed tickets issued by a client app (the portal in
`~/Documents/chess-arena`). It runs on its own server. No frontend lives here.

| Path | Contents | Notes |
|---|---|---|
| `crates/arena-core` | pure logic: clock, game, glicko2, pairing, ids, codec | no I/O, no async, no clock reads (inject time) |
| `crates/arena-store` | SQLite journal, writer, recovery, archive, reads | one writer connection, `BEGIN IMMEDIATE` |
| `crates/arena-server` | shards, sockets, auth, lobby, REST, metrics | the `arena` binary |
| `crates/arena-bot` | load-test bot | separate binary, never in the server |
| `spikes/*` | throwaway measurements that decide a design | results go to `docs/CAPACITY.md`, spikes are not production |

## Non-negotiable rules

- Quality over speed. Complete, tested, no TODO stubs, no dead or commented-out code.
- `#![forbid(unsafe_code)]` everywhere (workspace lint). If a dependency needs it, it is a dependency.
- A shard never blocks, never does I/O, never waits on SQLite or another shard. Time is
  injected (`Clock` trait, centiseconds), never read inside `arena-core`.
- Every inbound frame is validated totally: unknown, oversized or malformed input closes the socket
  with a code. It never panics. Panics inside a shard are caught per game.
- Pin dependencies to exact versions (`=x.y.z`), verified with `cargo info`; verify an upgrade by running.
- No secret, ticket, token, key or raw IP in logs, URLs or metrics labels.
- Performance and capacity claims need a measurement recorded in `docs/CAPACITY.md` with the
  command, box, date and numbers. Estimates are labelled as estimates.
- Lean infrastructure: no Redis, queue or second service.

## Gates (run narrow first, full once per branch by the orchestrator)

```bash
cargo fmt --all -- --check
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace
```

Use a separate target dir when several agents work at once:
`CARGO_TARGET_DIR=<repo>/target-<slice>` (git-ignored).

## Git

Branch from `main`, never commit to `main` from an agent session. Conventional Commits
`type(scope): summary`, scopes `core`, `store`, `server`, `bot`, `spike`, `docs`, `deploy`.
Implementors do not commit; the orchestrator commits after review. Stage explicit paths.

## Delegation

Opus (advisor, high) advises risky design and reviews diffs; Sonnet (implementor) builds from a
settled plan (medium; high for concurrency, storage, clocks; xhigh for auth/tickets); Haiku
(doc-researcher) looks up docs. Agents report briefly: what changed, what was verified, what
was not. Token saving is a priority: short tool output, no re-reading of docs, heavy tests only
as often as the claim needs.
