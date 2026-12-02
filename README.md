# arena-server

A standalone Rust live-chess game server. Live games are kept in memory in fixed shards,
SQLite is the journal and archive, players connect over WebSocket with short-lived signed tickets
issued by a client app. Design: [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md), decisions:
[`docs/DECISIONS.md`](docs/DECISIONS.md), agents: [`AGENTS.md`](AGENTS.md).

Status: design agreed, build in progress (see the slice table in the architecture doc).
Nothing here has been measured yet; every capacity number is an estimate until `docs/CAPACITY.md` says otherwise.
