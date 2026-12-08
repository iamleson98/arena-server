# Wire protocol (contract between `arena-server` and `web`)

Rust types are the source of truth (`crates/arena-server/src/wire`); TypeScript
types are **generated** (`ts-rs` for socket messages, `utoipa` + `openapi-typescript`
for REST) into `web/src/lib/api/generated/`. Never hand-edit generated files.
This document is the contract both sides are built from; change it first.

## 1. Conventions

- JSON, UTF-8. Socket frames are text frames, one JSON object per frame:
  `{"t": "<type>", "d": <payload>}` (short keys on hot messages, as lichess).
- IDs: games and tournaments are 8-char `[a-zA-Z0-9]`; users by lower-case
  `username` (`[a-z0-9_-]{2,20}`, case-insensitive unique, display case kept).
- Clocks in **centiseconds** (integers). Times are server UNIX ms (`ts`).
- Moves are UCI (`e2e4`, `e7e8q`, castling as king-to-rook-square `e1h1` in
  `chess960`, standard `e1g1` otherwise). SAN is sent only for the move list.
- Every game event carries `v`: the number of plies played after it. A client
  that sees `v` jump by more than 1 sends `resync`.
- Errors: socket `{"t":"err","d":{"c":"<code>","m":"<text>"}}`; REST uses
  RFC 9457 problem JSON `{type,title,status,detail,code}`.
- All inbound sizes are capped (frame ≤ 1 KiB, chat ≤ 140 chars). Unknown
  `t` is ignored; a malformed frame closes the socket with code 4400.
- Close codes: 4400 bad frame, 4401 unauthorised, 4403 banned, 4408 idle,
  4429 rate limited, 4503 server busy / reconnect (retry after `Retry-After`).

## 2. Socket lifecycle

1. `POST /api/v1/ws-ticket` (cookie auth, guests allowed) → `{ticket, expires_in: 30}`.
2. `GET wss://ws.<domain>/ws?ticket=<ticket>&v=1` upgrade. Ticket is single-use.
3. Server sends `{"t":"hello","d":{"user":{...}|null,"ts":<ms>,"server":"<build>"}}`.
4. Client subscribes to topics; sends `{"t":"p","d":{"l":<rtt_ms>}}` every 8-10 s;
   server answers `{"t":"n"}` (the pong). 30 s of silence → close 4408.
5. Reconnect: jittered backoff 0.5 s → 8 s; re-subscribe; per game send
   `{"t":"resync","d":{"g":"<id>","v":<last_v>}}`.

## 3. Client → server

| `t`                                                                                                                         | `d`                                                                                                                                              | Notes                                                              |
| --------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------ |
| `sub` / `unsub`                                                                                                             | `{"k":"me"\|"lobby"\|"game"\|"tour"\|"season","id"?:"…"}`                                                                                        | `game` as player or spectator decided by the server. Max 8 topics. |
| `move`                                                                                                                      | `{"g","u":"e2e4","l"?:<client_lag_ms>,"v"?:<expected_ply>}`                                                                                      | `v` guards against stale state.                                    |
| `resign` / `abort` / `draw-offer` / `draw-accept` / `draw-decline` / `rematch-offer` / `rematch-accept` / `rematch-decline` | `{"g"}`                                                                                                                                          |                                                                    |
| `flag`                                                                                                                      | `{"g"}`                                                                                                                                          | Claim the opponent's time ran out; server verifies, never trusts.  |
| `claim-abandon`                                                                                                             | `{"g"}`                                                                                                                                          | Allowed after the opponent was gone 60 s.                          |
| `chat`                                                                                                                      | `{"g","x":"text"}`                                                                                                                               | Rate limited, length capped.                                       |
| `seek`                                                                                                                      | `{"perf":"bullet"\|"blitz"\|"rapid"\|"classical","t":<initial_s>,"i":<inc_s>,"rated":bool,"min"?:<rating>,"max"?:<rating>,"col"?:"w"\|"b"\|"r"}` | One live seek per user per perf.                                   |
| `seek-cancel`                                                                                                               | `{"id"}`                                                                                                                                         |                                                                    |
| `challenge`                                                                                                                 | `{"to"?:"user","t","i","rated","col"?}` → server replies `challenge-created {"id","url"}`                                                        |                                                                    |
| `resync`                                                                                                                    | `{"g","v"}`                                                                                                                                      |                                                                    |
| `p`                                                                                                                         | `{"l":<rtt_ms>}`                                                                                                                                 |                                                                    |

## 4. Server → client

| `t`                 | `d`                                                                                                                                                                                                                 | Notes                                                                                                    |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| `hello`, `n`, `err` | see above                                                                                                                                                                                                           |                                                                                                          |
| `full`              | full game snapshot: `{"id","variant","perf","rated","players":{"w":P,"b":P},"moves":"e2e4 e7e5 …","v","clock":{"w","b","inc","run":"w"\|"b"\|null,"ts"},"status","result"?,"offers":{...},"chat":[...],"spec":<n>}` | Sent after `sub game` and `resync`. `P = {"u"?:name,"r"?:rating,"prov"?:bool,"ai":false,"online":bool}`. |
| `move`              | `{"g","v","u":"e2e4","s":"e4","c":{"w":<cs>,"b":<cs>},"ts"}`                                                                                                                                                        | Broadcast to all subscribers of the game. Clock values are **after** the move and lag compensation.      |
| `clock`             | `{"g","c":{"w","b"},"ts"}`                                                                                                                                                                                          | Only on corrections (compensation, resync), not a ticker.                                                |
| `end`               | `{"g","v","st":"mate"\|"resign"\|"stalemate"\|"timeout"\|"draw"\|"abort"\|"outoftime"\|"noStart"\|"abandon","res":"1-0"\|"0-1"\|"1/2-1/2"\|"*","rd"?:{"w":<delta>,"b":<delta>},"r"?:{"w":<new>,"b":<new>}}`         | Rating deltas follow within 250 ms (`rd`).                                                               |
| `offer`             | `{"g","k":"draw"\|"rematch","by":"w"\|"b","on":bool}`                                                                                                                                                               |                                                                                                          |
| `presence`          | `{"g","w":bool,"b":bool,"claim"?:<seconds_until_claim>}`                                                                                                                                                            |                                                                                                          |
| `chat`              | `{"g","u":"name","x":"text","ts"}`                                                                                                                                                                                  |                                                                                                          |
| `start`             | `{"g":"<id>","col":"w"\|"b"}`                                                                                                                                                                                       | A seek or challenge became a game: the client navigates.                                                 |
| `lobby`             | `{"seeks":[{"id","u","r","prov","perf","t","i","rated","col"}],"del":[ids],"full":bool}`                                                                                                                            | Batched once per second; `full:true` on subscribe.                                                       |
| `tour`              | `{"id","st":"created"\|"started"\|"finished","left":<s>,"players":<n>,"top":[{"u","s","r","rk"}],"me"?:{"rk","s","streak"}}`                                                                                        | Pushed at most every 2 s.                                                                                |
| `season`            | `{"id","st","ends_at","now","top":[{"u","s","rk"}],"me"?:{"rk","s","games","elig":bool}}`                                                                                                                           | Topic `season`; pushed at most every 5 s and on status change.                                           |
| `reconnect`         | `{"after_ms":<jitter>}`                                                                                                                                                                                             | Server restart: reconnect after the delay.                                                               |

## 5. REST (`/api/v1`, JSON)

| Method                | Path                                                                                                                | Auth                     | Purpose                                                                                                                 |
| --------------------- | ------------------------------------------------------------------------------------------------------------------- | ------------------------ | ----------------------------------------------------------------------------------------------------------------------- |
| POST                  | `/auth/register`                                                                                                    | none (+ Turnstile token) | `{username,password,email?}` → sets session cookie                                                                      |
| POST                  | `/auth/login`, `/auth/logout`, `/auth/guest`                                                                        |                          | login `{username,password,remember?}`; guest creates a temporary unrated account                                        |
| POST                  | `/auth/password-reset/request`, `/auth/password-reset/confirm`                                                      | none (+ Turnstile)       | e-mail link flow, always 204 on request                                                                                 |
| POST                  | `/auth/upgrade`                                                                                                     | guest session            | turn a guest into a registered account keeping its games                                                                |
| GET / DELETE          | `/me/sessions`, `/me/sessions/{id}`                                                                                 | session                  | list / revoke own sessions                                                                                              |
| POST                  | `/me/password`, `/me/email`                                                                                         | session                  | change; password change revokes other sessions                                                                          |
| GET                   | `/me`                                                                                                               | session                  | profile, ratings, preferences                                                                                           |
| PATCH                 | `/me`                                                                                                               | session                  | preferences (board theme, piece set, language, sound, premove)                                                          |
| POST                  | `/ws-ticket`                                                                                                        | session or guest         | see §2                                                                                                                  |
| GET                   | `/users/{name}`                                                                                                     |                          | public profile + ratings + counts                                                                                       |
| GET                   | `/users/{name}/games?cursor=&perf=&limit=`                                                                          |                          | finished games, cursor paged                                                                                            |
| GET                   | `/users/{name}/rating-history?perf=`                                                                                |                          | points for the chart                                                                                                    |
| GET                   | `/leaderboard/{perf}?page=`                                                                                         |                          | top players, cached 30 s; each row has `rank`                                                                           |
| GET                   | `/users/{name}/rank`                                                                                                |                          | `{perf: {rating, rank, of}}` for ranked perfs                                                                           |
| GET                   | `/leaderboard/tournaments?period=week\|all`                                                                         |                          | tournament points leaderboard                                                                                           |
| GET                   | `/users/search?q=&limit=`                                                                                           |                          | name-prefix search (min 2 chars), online flag                                                                           |
| GET                   | `/play/recommended`                                                                                                 | session                  | next tournament matching the user's rating/perf plus queue sizes and estimated waits                                    |
| POST                  | `/challenges`, GET `/challenges/{token}`, POST `/challenges/{token}/accept`                                         | session or guest         | friend challenge by link or direct                                                                                      |
| GET                   | `/games/{id}` / `/games/{id}.pgn`                                                                                   |                          | finished or live snapshot / PGN export                                                                                  |
| GET                   | `/games/live?limit=`                                                                                                |                          | top-rated live games (TV), cached 2 s                                                                                   |
| GET                   | `/tournaments?status=&perf=&max_rating=&from=&to=`                                                                  |                          | list with filters (`status`: upcoming, running, finished)                                                               |
| GET                   | `/tournaments/{id}`                                                                                                 |                          | detail + standings (cached 2 s)                                                                                         |
| POST                  | `/tournaments/{id}/join`, `/withdraw`                                                                               | session                  |                                                                                                                         |
| POST                  | `/tournaments`                                                                                                      | `manage_tournaments`     | create (name, duration, perf, time control, start)                                                                      |
| GET                   | `/seasons/current`, `/seasons/{id}`                                                                                 |                          | `{id,name,status,starts_at,ends_at,review_ends_at,now,perfs,rule,prizes}`; `now` is server UNIX ms for countdown offset |
| GET                   | `/seasons/{id}/standings?page=`                                                                                     |                          | rank, user, score, rating, rd, games, distinct opponents; cached 5 s; `me` row when logged in                           |
| GET                   | `/seasons/{id}/podium`                                                                                              |                          | provisional (`review`) or final top 3 with trophies                                                                     |
| GET                   | `/seasons/champions`                                                                                                |                          | previous seasons' podiums (home page)                                                                                   |
| GET                   | `/sponsors`                                                                                                         |                          | active sponsors by tier, cached 60 s                                                                                    |
| GET                   | `/r/{sponsor_id}`                                                                                                   |                          | 302 to the sponsor link, counts the click                                                                               |
| GET/POST/PATCH/DELETE | `/admin/seasons`, `/admin/seasons/{id}/finalists`, `/admin/seasons/{id}/disqualify`, `/admin/seasons/{id}/finalise` | `admin`                  | season management and review                                                                                            |
| GET/POST/PATCH/DELETE | `/admin/sponsors`, `/admin/sponsors/{id}/logo`, `/admin/sponsors/stats`                                             | `admin`                  | sponsor CRUD, multipart logo upload                                                                                     |
| GET/POST              | `/admin/users`, `/admin/users/{id}/ban`, `/admin/audit`                                                             | `admin`                  | user moderation and audit log                                                                                           |
| GET                   | `/healthz`, `/readyz`                                                                                               | none                     | liveness / readiness (writer queue not saturated)                                                                       |
| GET                   | `/metrics`                                                                                                          | localhost only           | Prometheus                                                                                                              |

Pagination is cursor-based (`next` opaque string). Rate limits return 429 with
`Retry-After`. All user-facing server strings are keys localised by the client
(en + vi), the server returns codes, not prose.

## 6. Perf categories and time controls

`perf` = category by estimated duration `t + 40·i` seconds: ultraBullet < 29,
bullet < 180, blitz < 480, rapid < 1500, classical ≥ 1500. v1 offers bullet,
blitz, rapid, classical (all standard chess). Variants (chess960, etc.) are
reserved in the schema (`variant` column) but not offered in v1.

## 7. Compatibility

`v=1` query parameter on the socket. Additive changes keep `v=1`; a breaking
change bumps it and the server accepts N and N-1 for one release.
