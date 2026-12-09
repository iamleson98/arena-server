# Wire protocol v1: game messages

Rust is the source of truth: `crates/arena-server/src/wire.rs` (frames),
`crates/arena-server/src/shard/types.rs` (windows, caps), `src/auth.rs` (tickets) and `src/conn.rs`
(socket). Sections 1 to 4 are the messages of a game; section 5 is the socket lifecycle (upgrade,
authentication, heartbeat, close codes); section 6 is the REST API of the portal and section 7 the
lobby (seeks, quick pairing, friend challenges). Chat is not in v1.

## 1. Conventions

- WebSocket text frames, one JSON object each: `{"t":"<type>","d":{...}}`. Server frames are
  encoded once per event and the same bytes go to every recipient.
- Game ids: 8-character base62 (`arena_core::ids`), key `g`. Time-ordered, so text order is
  creation order.
- Clocks: integer **centiseconds**. `ts` is the server wall time in milliseconds.
- Moves: UCI on the wire (`e2e4`, `e7e8q`, castling as the king's two-file step `e1g1`). SAN
  (`s`) is sent only in `move` frames.
- `v` is the game's event sequence. Every `move`, `offer` and `end` frame carries the `v` it
  produced; one command can produce several events (a move that mates sends `move` with `v = n`,
  then `end` with `n + 1`). A client that sees a gap sends `resync`. `presence` and `clock`
  frames are not events and carry no `v`. After a server restart `v` restarts from the replayed
  moves: the server answers every reconnect with `full`, and clients adopt its `v`.
- Inbound limits: a frame is at most **2048 bytes**. Unknown `t` is ignored. A malformed frame
  (invalid JSON, a missing or mistyped field, a bad id, a UCI string that is not 4 or 5 ASCII
  characters, a string with an escape sequence) closes the socket with **4400**.
- A refused command is answered with `err` to the sender only; the connection stays open.
- Slow consumers: a socket whose outbound queue is full is closed with 4408 and reconnects to a
  `full` (section 5).

## 2. Client to server

| `t` | `d` | Notes |
|---|---|---|
| `sub` | `{"k":"game","id":"<g>"}` | Join as player (the ticket's user is one of the two) or spectator. Answered with `full`, or, for a game that is not in memory, with the archived result (`end` with `"arch":true`, section 3) or `err gone` carrying the game id. A socket holds **at most 16** subscriptions (each is a spectator seat on that game's shard): a 17th game is answered `err capacity` with that game's id, and subscribing again to a game already held is free (a fresh `full`). Other `k` values belong to later slices and are ignored here. |
| `unsub` | `{"k":"game","id":"<g>"}` | Leave. A player leaving counts as gone. Always works for a game the socket subscribed to, even if the server's per-socket cache forgot its handle; leaving frees the seat (and one of the 16). A game that finished and left memory still counts until the client unsubscribes. |
| `move` | `{"g","u":"e2e4","l"?:<lag_cs>,"v"?:<seen_v>}` | `l` is the client's lag claim in centiseconds, capped by the server at `min(claim, RTT, 100)`. `v`, if present, must not predate the last **move** event of the game (offers and other events do not make a move stale), else `err stale` plus a `full`. |
| `resign`, `abort`, `draw-offer`, `draw-accept`, `draw-decline`, `claim-draw`, `flag`, `claim-abandon` | `{"g"}` | See section 4. |
| `resync` | `{"g","v"}` | Always answered with `full`. |
| `seek` | `{"t","i","rated"?,"col"?}` | Wait in the quick-pairing pool of that time control (section 7). `t` initial seconds, `i` increment seconds (integers), `rated` default `false`, `col` `"w"`, `"b"` or `"r"` (default). A **rated** seek ignores `col`: rated colours are always a coin flip (D-61). Answered `seek-ok`, or `err`. |
| `seek-cancel` | none | Leave every pool. Always answered `seek-end` (`why: "cancel"`). |
| `challenge` | `{"to"?:"<user>","t","i","rated"?,"col"?}` | A friend link (section 7). `to` is a canonical decimal user id: only that user may accept. Answered `challenge-created`, or `err`. |
| `challenge-accept` | `{"token":"<32 lowercase hex>"}` | Take a link. Both players get `start`, or the acceptor gets `err`. |
| `rematch-offer`, `rematch-accept`, `rematch-decline` | `{"g"}` | Rematch of a finished 1-vs-1 game between its two players (section 7). `rematch-offer` of a player whose opponent already offered accepts, as `draw-offer` does. `rematch-decline` declines the opponent's offer, or withdraws one's own. Any socket of the user may send them. |

## 3. Server to client

| `t` | `d` | Notes |
|---|---|---|
| `start` | `{"g","col":"w"\|"b"}` | A game was created for you (by the lobby: a pairing or a challenge). Sent only after the game's `Create` journal record is committed (so a restart never forgets a game the player was told about), to the player's newest socket; a player without a socket gets no `start` but the game exists: the next `hello` names it. |
| `seek-ok` | `{"id"}` | The seek is in its pool (a repeated `seek` of the same pool keeps its place and answers the same `id`). `id` is the seek's source id (per process; it ends up in the game's header as `src`). |
| `seek-end` | `{"why":"cancel"\|"expired"}` | The seek left its pools without a game: you cancelled, or it waited `lobby.seek_ttl_ms` (120 s). Not sent when a game started (`start` is). |
| `rematch` | `{"g","by":"w"\|"b","on":bool,"exp"?:<unix ms>,"why"?:"decline"\|"cancel"\|"expired"\|"playing"}` | The rematch offer of `by` (its colour in game `g`) is open (`on:true`, `exp` is its expiry) or over (`on:false`, `why`: the opponent declined, the offerer withdrew, it ran out, or one of the players started or sought another game). Sent to both players' newest socket. The success of an accept is the ordinary `start` of a new game. |
| `challenge-created` | `{"id","token","exp"}` | `token` is 32 lowercase hex digits and **secret**: it is the link. `exp` is Unix ms. `id` is the source id of the game it will make. |
| `full` | `{"g","v","rated","w":P,"b":P,"moves":"e2e4 e7e5","c":{"w","b","init","inc","run":"w"\|"b"\|null,"ts"},"st","res","off":"w"\|"b"\|null,"spec":<n>}` | `P = {"u":name,"r":rating,"on":bool}`. `c.w` and `c.b` are exact at `ts`; when `run` is set that side counts down from `ts`. `st` is `started` or the end status, `res` the PGN result token. |
| `move` | `{"g","v","u","s","c":{"w","b"},"ts"}` | Broadcast to players and spectators; it is also the mover's ack. `c` is the stored clock **after** the move (compensation and increment applied). |
| `clock` | `{"g","c":{"w","b"},"run","ts"}` | A correction, not a ticker: sent when a recovered game's clock resumes. |
| `offer` | `{"g","v","k":"draw","by":"w"\|"b","on":bool}` | `on:false` clears the offer of `by` (declined, or the opponent moved). |
| `presence` | `{"g","w":bool,"b":bool,"claim"?:<secs>}` | `claim` is present while exactly one side is away in a started game: seconds until the present side may `claim-abandon` (`0` = now). |
| `end` | `{"g","v","st","res","c":{"w","b"}}` | `st`: `mate`, `resign`, `stalemate`, `draw`, `repetition`, `fifty`, `insufficient`, `timeout`, `outoftime`, `aborted`, `noStart`, `abandon`. `res`: `1-0`, `0-1`, `1/2-1/2`, `*`. Rating changes are not pushed in v1: the writer computes them in the archive transaction and the portal reads them from `GET /api/v1/games/{id}` (`rating`). **`"arch":true`** (extra field) marks the answer to a `sub` for a game that is no longer in memory (it ended more than 60 s ago, or while the client was away across a restart): the result is final and **its `v` must be ignored entirely**: it is the game's plies plus one, not the event count (a live `v` also counts offers and other events), so it can be lower than a `v` the client already saw; apply no gap check and no duplicate or ordering check to it, `c` holds each side's clock after its last move (the initial time before its first; 0 for the side that lost `outoftime`), and the socket takes no seat (the subscription does not count against the 16) and receives no `full` or later frame for that game. Any authenticated user may ask: the archive lists every result, friend games included, on the portal's feed (section 6); the only limit is one lookup in flight per socket. |
| `rating` | `{"g","perf","st":"applied"\|"failed","w"?:R,"b"?:R}` | `R = {"u","before","after","rd","delta"}` (`u` the user id as a decimal string, ratings rounded integers, `rd` after the game). Sent once the archive transaction of the rated game `g` committed (D-57), to every socket of both players, never to spectators or guests, and only for games decided while the server ran (not for games repaired at start-up). It is not an event (no `v`) and may arrive **before or after** `end`: match it by `g`. `"st":"failed"` means the rating update was refused and the ratings did not change; it carries no `w`/`b`. Best effort: a socket with a full queue misses it, and `GET /api/v1/games/{id}` stays the record. |
| `reconnect` | `{"after_ms"}` | The server is draining: reconnect after the delay. |
| `err` | `{"g"?,"c":"<code>","m":"<text>"}` | `c` is stable and localised by the client; `m` is English debugging text. |

Error codes: `gone` (unknown, finished-and-evicted or reused game handle; it **always carries `g`**: for a `sub` it means the game is in neither the shards nor the archive, so a client waiting on that game gives up), `notplayer`, `over`,
`turn`, `illegal`, `badmove` (unparsable move), `stale`, `paused` (clock paused after a restart),
`tooearly` (resign or offer before ply 2), `offerpending`, `nooffer`, `notabortable` (ply >= 2),
`noclaim`, `cooldown` (offered again within 20 plies of an offer that was declined),
`notflagged`, `claimearly`, `present` (opponent is connected), `away` (the socket was marked
away; resubscribe), `displaced` (another socket of the user took over: this one now only
watches), `busy` (the server drains or sheds load, or a lobby cap or queue is full, or the archive lookup of a `sub` could not be taken; it carries `g` for a game command or a `sub`; retry later),
`capacity` (a game's spectator or guest cap, or the socket's subscription limit), `private` (a guest asked for an unrated game, section 5.7; carries `g`). Lobby codes (section 7):
`already-playing`, `bad-time-control`, `rate-limited`, `no-such-challenge`, `no-rematch` (no open
slot for that game: unknown, past its window, not the user's game, its end not yet durable, or
forgotten by a restart); a rematch also answers `nooffer` (accept or decline without an offer of
the opponent), `cooldown` (offered again after a decline) and `busy` (shedding).

Size: the largest frame the server sends is a `full` of an 18,000-ply game, about 90 KB (the
move list is capped at that many plies). The connection layer's outbound write cap must be at
least **128 KiB** (`wire::MAX_OUTBOUND_BYTES`).

## 4. Rules the server enforces

- **Order of a move.** Membership, game over, stale `v`, turn, legality, then the clock. An
  illegal move never costs time. A move that arrives out of time (even with lag compensation) is
  not played: the game ends `outoftime`.
- **Flag fairness.** The flag timer fires 5 cs after the deadline (`FLAG_DRAIN_SLACK_CS`); inputs
  already queued are processed first, so a move stamped before the deadline wins the race. The
  `flag` claim is queued and answered at the next tick, after every queued input (a move
  stamped before the deadline wins over the claim too); it is accepted only after the same
  instant and only against the side on move.
- **First move.** Each side must move within 30 s (estimated duration `initial + 40 * inc` under
  8 min), 60 s (under 25 min) or 180 s (classical); otherwise `end noStart`. The window starts at creation, before `start` is released, so
  writer lag counts against it. `abort` is allowed before ply 2 only.
- **Presence and abandonment.** A side whose socket is gone for the **abandon window** (10 s under
  3 min estimated, 20 s under 8 min, 40 s under 25 min, 60 s classical) can be beaten by
  `claim-abandon` from the other side (`end abandon`). Only a started game (ply >= 2) can be
  abandoned, and only while its clock runs (`err paused` after a restart until the clock
  resumes). The game never ends by itself on abandonment; the clock does that.
- **Draw offers.** From ply 2. Offering while the opponent's offer is pending accepts it. The
  opponent's move declines. A declined offerer waits 20 plies. `claim-draw` works for either
  player on threefold repetition or 100 half-moves; fivefold repetition, 150 half-moves and
  insufficient material end the game automatically. A flag against a side whose opponent cannot
  mate is a draw.
- **Sockets.** A user's newest socket becomes the player; an older socket of the same user keeps
  receiving frames as a spectator (after an `err displaced`) and cannot move. Spectators are capped per game (default 200).
- **After a restart.** Every clock returns to its value after the last journaled move. The game
  stays paused until the side to move subscribes or **30 s** pass, then `clock` is sent. Pending
  draw offers are lost. Abandon windows start when the clock resumes, never during the pause.
- **Finished games** stay in memory for 60 s (late `full`, spectators), then handles to them
  answer `err gone` and a `sub` is answered from the archive (`end` with `arch`, section 3;
  `err gone` when the game is not archived either). At most one such lookup per socket is in
  flight and the server queues a bounded number: beyond that the `sub` is answered `err busy`
  with the game id. A game's 60 s in memory count from its end, not from the commit of its
  result: if the store lags that long, a `sub` can get `err gone` for a game whose result is
  about to be archived. A client that gets `gone` for a game it saw running retries the `sub`
  once after a few seconds and treats `gone` as final only after that retry.
- **While the server drains** (after `reconnect` was sent, until the process exits) every game
  is frozen. First, a game whose running clock is already out of time at that instant ends
  `outoftime` and queued `flag` claims are answered (the result reaches the players by its
  `end` frame, or from the archive after the restart). From then on `move`, `resign`, `abort`,
  `draw-*`, `claim-*` and `flag` are answered `err busy` carrying `g`, and the flag, first-move
  (`noStart`) and abandon deadlines do not fire: no new result is created during the drain.
  Reads (`sub`, `unsub`, `resync`) still work. **Clock consequence:** a clock that was running
  keeps counting in memory but nothing ends the game on it, and after the restart every clock
  returns to its value after the last journaled move (the rule above): the drain is never
  charged to a player, nor is the time the side to move had already spent thinking when it
  began (unless that side was already out of time: then it lost, as above).

## 5. Socket lifecycle (v1)

Source: `crates/arena-server/src/{conn,auth,serve,admission,registry}.rs`.

### 5.1 Connect and authenticate

1. **Endpoint.** `wss://<host>:<port>/ws`, HTTP/1.1 only, TLS in the server process. Any other
   path or method is a 404. The upgrade carries no subprotocol, cookie or query string:
   **a ticket is never put in the URL.** When the server has an `Origin` allow list, a request
   whose `Origin` header is not on it gets 403 (requests without `Origin` are not affected).
2. **Frames.** Text frames only, one JSON object each (section 1). Inbound frames are at most
   2048 bytes (more closes 4400). After authentication a binary frame closes 4400; before it,
   4401.
3. **First frame = auth, within 3 s of the upgrade.** Exactly one of
   ```
   {"t":"auth","d":{"ticket":"v4.public.<...>"}}
   {"t":"auth","d":{"resume":"r1.<...>"}}
   ```
   Anything else (silence, another message type, a binary frame, both credentials, a bad or
   replayed ticket) closes **4401** with the reason text `unauthorized`: the client is never told
   which check failed. Two refusals are told apart on purpose: a user on the operator's deny
   list gets **4403** (a new ticket will not help) and a ticket refused only because the
   server's replay set is full gets **4503** (the server is busy, the ticket was not used up).
   While the server sheds load (writer lag) the decision to admit comes **after** this check: a
   user who holds a live game is let in, anyone else gets 4503. A ticket that was verified and
   then refused for shedding is spent: fetch a new one before retrying (a resume token is not). Fields the client adds (`sub`, `user`, `u`, ...) are ignored; the user of a
   socket comes only from the verified ticket or resume token and is the only identity ever
   passed to a game (the `sub` frame has no user field).
4. **`hello`**, the first server frame after a good auth frame:
   `{"t":"hello","d":{"v":1,"u":"<user id>","name":"<name>","resume":"r1...","exp":<unix ms>,"ts":<unix ms>,"hb":10000,"idle":30000,"g":"<game id>"}}`.
   `g` is present when the user holds a live game: a client that lost its `start` (a reconnect, a
   restart, a pairing while it had no socket) subscribes to it.
   `ts` is the server wall clock in ms (to estimate the client's offset), `hb` the heartbeat
   interval and `idle` the silence after which the server closes, both in ms, `resume` the resume
   token and `exp` its expiry. The client then sends `sub` for the game it wants (`full` answers);
   it does not need to resubscribe on the same socket afterwards.

### 5.2 Ticket (issued by the portal)

PASETO **v4.public** (Ed25519). Footer `{"kid":"<key id>"}` names the key in the server's keyring
(several keys may be valid at once during a rotation). Payload claims:

| claim | rule |
|---|---|
| `sub` | the user id as a decimal string: canonical, no sign or leading zero, in **`1..=2^53-1`** (`9007199254740991`: the largest integer a JavaScript portal holds exactly; a larger id is refused as a bad claim) |
| `name` | display name, 1 to 20 characters: Unicode letters and digits plus ASCII `space _ - .`; no leading, trailing or doubled space. Controls, bidi overrides and isolates, zero-width characters, combining marks and blank-looking letters (Hangul fillers) are refused, so the portal must send Unicode **NFC** (Vietnamese precomposed). Look-alike letters are not detected. |
| `rh` | rating hint (number, optional, default 1500), rounded and clamped to 400..4000. It seeds the rating of a **new** user only and is ignored afterwards (D-09, owner to confirm). |
| `iat`, `exp` | RFC 3339 strings, strict form `YYYY-MM-DDTHH:MM:SS[.f]` + `Z` or `+HH:MM`. `exp > iat` and `exp - iat <= 60 s`. |
| `jti` | 32 lowercase hex digits (128 bit), single use |
| `aud` | exactly `arena-ws` |
| `dh` | optional device hash: 1 to 64 characters of `A-Z a-z 0-9 _ -` (anything else refuses the ticket as a bad claim). The portal derives it from the player's device (for example a keyed hash of a device cookie; never a raw identifier). Rated pools never pair two seeks carrying the same `dh` (section 7, D-60). It travels into the resume token and is never logged or shown. |

Clock rules: the server accepts a ticket while `iat <= now + 5 s` and `now <= exp + 5 s` (5 s of
portal-to-server clock skew, configurable up to 30 s) and refuses `iat` earlier than **boot minus
5 s** (the replay set does not survive a restart). The `jti` is remembered until `exp` plus the
skew; the set holds 1,000,000 ids and refuses new tickets beyond that. Issue tickets only when
the player is about to connect; 30 s lifetimes are enough.

### 5.3 Resume token

After any successful login the server issues an HMAC-SHA256 token (`r1.` + hex) over the user,
name, rating hint, expiry, a random nonce and the ticket's `dh` when it had one (payload version
byte 2; version 1, without a device, is still issued and accepted). It is opaque to the client. It is valid 15 minutes,
**accepted as the auth frame instead of a ticket**, and not single use (a client may hold several
sockets). Every `hello` carries a fresh one and the server sends another inside an `n` answer once
the current one is 10 minutes old, so a long game keeps a usable token; a chain of refreshes ends
4 hours after the original ticket login, then the portal must issue a new ticket. A rejected
resume token closes 4401 like a rejected ticket: the client falls back to a ticket from the
portal. Rotating the server's resume key invalidates outstanding tokens the same way.

### 5.4 Heartbeat, clocks and latency

- The client sends `{"t":"p"}` every `hb` ms (any inbound frame counts as liveness). The server
  answers `{"t":"n","d":{"ts":<unix ms>}}`, plus `resume` and `exp` when it refreshes the token.
- A socket silent for more than `idle` (30 s) is closed with **4408** and the reason
  `heartbeat timeout`. One sweeper per registry shard checks every 5 s; there is no timer per
  socket.
- The server also sends WebSocket ping frames (browsers answer them with no application code)
  and uses the round trip, matched on a sequence it keeps itself, as the `server RTT` cap of a
  move's lag claim (ARCHITECTURE section 5).
- Every inbound message, control frames included, costs one token of a per-socket bucket (20 per
  second, burst 40); an empty bucket closes **4429**.

### 5.5 Close codes

| code | meaning | client action |
|---|---|---|
| 1012 | the server is restarting (graceful stop) | reconnect after the `reconnect` delay |
| 4400 | malformed, oversized or binary frame (section 1) | fix the bug; reconnect with backoff |
| 4401 | not authenticated (see 5.1) | fetch a fresh ticket from the portal |
| 4403 | the user is on the operator's deny list (a ban or kick): sent to every live socket of the user when it is put there, and to every login attempt until it ends | **do not reconnect**: a new ticket or resume token is refused the same way |
| 4408 | slow consumer (outbound queue full: 128 frames or 256 KiB, whichever first; a write timed out) or heartbeat timeout | reconnect, `sub` again (a `full` answers) |
| 4409 | a newer socket of the same user pushed this one out (at most 4 sockets per user; the oldest socket that holds no game goes first) | **do not reconnect by itself**: ask the user, or two tabs evict each other forever |
| 4429 | rate limit | back off, reconnect |
| 4503 | the server is full, draining or shedding load (`journal_age`), or its replay set is full; the reason text is `retry-after=<seconds>` | retry after that delay plus jitter (with a new ticket if the first was verified) |

A close frame is followed by the peer's reply or one second at most. A connection can also be
dropped without a close frame: before TLS when the address has too many connections (200,
IPv6 per /64) or the network (IPv4 /24, IPv6 /64) opens connections faster than 20 per second
(burst 40; **five times that for the first 90 seconds after the server started**, the reconnect
storm window), or when the server holds its maximum of sockets or TLS handshakes in flight
(overall, or 64 from one network). Treat a failed connect like 4503: back off with jitter.

### 5.6 Reconnect and drain

- After any close except 4401 and 4409, reconnect with exponential backoff (1 s, doubling, cap
  30 s) and full jitter; send the resume token if it has not expired, otherwise a fresh ticket;
  then `sub` for the current game. The server answers with `full` and the client adopts its `v`
  (section 1). A game keeps running while the socket is away; the opponent sees `presence`
  (section 4).
- On a graceful stop the server sends every socket `{"t":"reconnect","d":{"after_ms":N}}` with
  `N` random in 0..=spread (150 ms per 1000 sockets, between 0.5 s and 15 s), then closes the
  remaining sockets with 1012 after a 2 s grace. A client acts on the **first** `reconnect` it
  receives: it closes the socket and reconnects after `N` (game shards may repeat the frame to
  players of live games with the maximum delay; later ones are ignored). From the shards'
  `reconnect` on, commands for a game are answered `err busy` with its `g` (section 4): do not
  retry them on this socket, reconnect and `sub`.
- A client that missed the end of its game (it was away more than 60 s, or the server restarted)
  and subscribes to it gets the archived `end` with `"arch":true` (section 3), final: adopt it
  ignoring its `v` entirely (no gap or duplicate check) and take no seat. `err gone` with `g`
  means the server holds no such game (retry once after a few seconds for a game that just
  ended, section 4). A client without an API key (a browser) has no other way to learn the result, so
  it must treat `end` with `arch` like a live `end`.


### 5.7 Guest socket (watching without an account, D-52)

`GET /watch` on the same TLS listener upgrades to a read-only socket with no ticket and no auth
frame. The server sends at once
`{"t":"hello","d":{"v":1,"guest":true,"ts":<unix ms>,"hb":10000,"idle":30000}}` (no `u`, `name`,
`resume` or `g`).

- Inbound: `p`, `sub`, `unsub` and `resync` only, with the shapes of section 2. Any other known
  command (`move`, `seek`, `challenge`, `resign`, ...) closes the socket with **4400**; unknown `t`
  is ignored, and so is an `auth` frame (the socket stays a guest).
- A guest watches **rated** games only: `sub` of an unrated game is answered `err private` with
  `g`. A guest `sub` for a game that is not in memory is answered `err gone` with `g` at once,
  with no archive lookup: read the result from `GET /pub/v1/games/{id}` (section 8).
- A guest gets what a spectator gets (`full`, `move`, `clock`, `offer`, `presence`, `end`) and
  counts in `spec`; never `start`, `rating` or lobby frames.
- Limits (`[spectate]`): at most `guest_subs` (4) subscriptions per socket and
  `max_guests_per_game` (2,000) guests per game, separate from the 200 logged-in spectators
  (`err capacity` with `g`; a refused `sub`, like `private` and `gone`, frees its slot); `guest_msg_per_s` 5, burst 10 (then **4429**). At most
  `max_guest_sockets` (3,000) guest sockets and `guest_per_ip` (128) per address: a refusal is
  `503` with `Retry-After` before the upgrade (or **4503** after it). Guests are refused while the
  server drains or sheds load. The connection and handshake limits of section 5.5 apply to them
  too. The config check keeps `max_guest_sockets` plus `pub.max_http_conns` plus the handshake
  reserve within `limits.max_sockets`, so guests and browsers never take a player's place. A
  refused upgrade on `/ws` or `/watch` is answered with `Connection: close`.
- A `full` sent to many watchers at once is encoded once and reused until the game's next event
  or for one second; its clocks are exact at its `ts`, only `spec` may be up to a second old.

## 6. REST API (admin listener, `crates/arena-server/src/rest.rs`)

For the portal. It is served by the admin listener (`listen.admin_addr`, plain HTTP, loopback by
default) next to `/healthz`, `/readyz` and `/metrics`, and only when `api.key_file` is set (and a
store is in use: there is no REST API with the development in-memory journal). Put a
TLS-terminating proxy of your own in front of `/api/v1/` if the portal is on another box, and do
not expose `/metrics` through it.

- **Auth.** `Authorization: Bearer <key>`, the key being the content of `api.key_file` (at least
  32 characters, `openssl rand -hex 32`). The comparison is constant time; a wrong or missing key
  is `401` (and counts against a separate budget of 10 failures per second, then `429`).
  Authenticated requests are limited to `api.rate_per_s` (50, burst 100): `429 rate-limited`.
  The key is read at start; rotating it takes a restart.
- **Errors.** `{"code":"<stable>","message":"<English>"}` with the status: `400` (`bad-id`,
  `bad-user`, `bad-limit`, `bad-cursor`, `bad-query`, `bad-perf`, `bad-body`, `bad-until`), `401
  unauthorized`, `404 not-found`, `413` (body over 1 KiB), `429 rate-limited`, `503 busy` (too many
  reads in flight, the store busy, or earlier ban changes still waiting for the store: nothing
  changed), `full` (deny list full) or `not-stored` (a ban change is in
  force but not stored within a few seconds; the server keeps writing it, but send the same call
  again), `500 internal`.
- **Bounded reads.** At most `api.read_concurrency` (default `store.readers` minus
  `archive_answer.permits`, at least 1; with an API key the permits must be below
  `store.readers`) reads run at once. These are semaphores over one pool of `store.readers`
  connections, which the archive answer of a `sub`, the lobby's rating reads and a backup also
  use: a request may still wait for a connection; a request waits one second for a slot, then `503 busy`.
- **Validation.** User ids are canonical decimal strings in `1..=9007199254740991`; game ids are
  8 base62 characters; query strings accept only the listed keys (each once) and values of
  letters, digits and `. _ : -`; `limit` is `1..=200` (default 50).
- **Only committed games.** The API reads committed rows only. A game id is never served before
  its result is archived (a game in progress is `404`), and the `start` frame of a game is itself
  gated on the `Create` record's commit. A game that was quarantined (D-31: its record can never
  be stored) is **absent** from the archive, the feed and the PGN; its result is not available
  through the API, only in the log and `arena_store_quarantined_total`.

| Method and path | Answer |
|---|---|
| `GET /api/v1/games/{id}` | The archived game: `{"id","w","b","init","inc","rated","perf","perf_name","src","start_ms","end_ms","st","res","plies","seq","rating":{"state","w","b"},"moves":"f2f3 e7e5 ...","clk":[cs,...]}`. `w`, `b` are user ids (strings); `init`, `inc`, `clk` are centiseconds; `st` and `res` as in `end`; `rating.state` is `applied` (then `w` and `b` are `{"before","rd","delta"}`), `unrated` or `failed`. |
| `GET /api/v1/games/{id}.pgn` | The game as PGN with `[%clk]` comments (`application/x-chess-pgn`). Players are named by user id. |
| `GET /api/v1/users/{user}/games?after=&limit=` | `{"games":[<summary>],"next":"<cursor>"}` newest first; the summary is the game object without `moves` and `clk`. `next` (`<end_ms>.<game id>`) is present when the page is full; pass it as `after`. |
| `GET /api/v1/users/{user}/rating/{perf}` | `{"user","perf","perf_name","rating","rd","provisional","games","last_ms"}`; `perf` is a name (`ultrabullet`, `bullet`, `blitz`, `rapid`, `classical`) or its code (1 to 5). `404` for a user without a rating row in that perf. |
| `GET /api/v1/feed?after_seq=&limit=&moves=` | `{"games":[<summary>],"next_seq":n}`: games in the order their archive transaction committed (`seq`), after `after_seq` (default 0). Continue with `next_seq` (the last `seq`, or `after_seq` when the page is empty). Not game ids: they are ordered by creation and a long game would be missed. Every archived game is listed, friend games included (no filter). **`moves=1`** (opt-in; any other value is `400 bad-query`): each item is the `games/{id}` shape instead, the summary plus `moves` and `clk`, read from the same rows in the same query and holding one read slot, so a mirror needs no per-game read (a 200-game page: `docs/CAPACITY.md`). |
| `GET /api/v1/live` | Counts only: `{"games","sockets","seeks","pools","challenges","shedding","ready"}`. |
| `GET /api/v1/live/games?limit=&after=` | Games in progress: `{"games":[{"id","w","b","init","inc","rated","ply","last_move_age_ms"}],"next":"<id>"\|null}` by ascending game id (creation order); `limit` is `1..=200` (default 50, else `bad-limit`); `after` is the `next` of the previous page (`bad-cursor`); `next` is the last id of a full page. Served from the shards' own snapshots, never from the store (no read slot is taken): each shard republishes at most once a second and only after a change, so a row is up to about a second old (`Cache-Control: max-age=1`). A game is listed only once its `Create` is committed and drops out as soon as its result is decided. Ids are ordered by creation second only, and each shard republishes on its own 1 s schedule, so a paging walk can miss games started in its last ~2 s; restart from the beginning to refresh. |
| `GET /api/v1/leaderboard/{perf}?limit=` | `{"perf","players":[{"rank","u","name","r","rd","games","last_ms"}]}`: the public leaderboard filters (section 8), read from the store on each request. |
| `GET /api/v1/seasons/{id}/standings?limit=` | The season standings of section 8 (`limit` up to 10,000, default 500) with every player not yet eligible and what each still misses (`missing`: games, opponents, rd, inactive), plus `replaying` (`true` while an amendment is being folded: newer standings follow) and `skipped`: the archived games that did not count, per reason (`unrated`, `no_result`, `other_perf`, `other_control`, `outside_window`, `void`, `outside_session`, `origin`, `short`, `self_play`, `excluded`, `pair_cap`, `rating`; every reason, zeros included; a game is counted under the first rule it fails, in this order); `503 warming` until the first fold. |
| `POST /api/v1/revoke` | Body `{"user":"<id>","until_ms":<unix ms in the future>}`. Denies the user's tickets and resume tokens (4403) until then and closes their live sockets with 4403: `{"user","until_ms","closed"}`. Persisted (D-63): answered once the ban is committed, so it survives a restart; a later call for the same user replaces it. |
| `DELETE /api/v1/revoke/{user}` | Lifts it, in memory and in the database, answered after the commit: `{"user","cleared"}`. |

The deny list is in memory (D-26): a restart forgets it. The portal must also stop issuing
tickets for the user (`docs/RUNBOOK.md` section 9).

## 7. Lobby: seeks, quick pairing, friend challenges (`crates/arena-server/src/lobby/`)

One lobby task creates every game (D-08). Sockets send their requests through a bounded queue; a
full queue answers `err busy`. Everything the lobby holds is in memory: **a restart forgets
seeks and challenge links**, but never games (the live-game index is rebuilt from the journal
before the listener opens, so a recovered player is still "playing").

- **Time controls.** Initial `15 s..=3 h`, increment `0..=180 s`, else `err bad-time-control`.
  The rating category is chosen by `t + 40 * i`: under 30 s `ultrabullet` (1), under 180 s
  `bullet` (2), under 480 s `blitz` (3), under 1500 s `rapid` (4), else `classical` (5).
- **One live game per user.** A user in a game gets `err already-playing` for `seek`,
  `challenge`, `challenge-accept` and the rematch frames (and for accepting a link whose creator is playing). A new
  game cancels the user's seeks. The user is free again when the game's `End` journal record is
  committed, the same commit that releases the `end` frame: a client that has read `end` is free
  (D-59). Between the result and that commit (normally one writer tick, about 10 ms) requests
  are `err already-playing`, and during a store outage until the store writes again.
- **Limits.** 10 seeks, challenges and accepts per user per minute (`lobby.rate_per_min`; over:
  `err rate-limited`, the rate of malformed or refused requests counts too, `seek-cancel` is
  free); at most 4 seeks per user (one per pool; a repeat of the same pool is idempotent) and
  3 open challenges; total caps 50,000 seeks and 10,000 challenges (`err busy`). While the server
  sheds new games (`journal_age` over 250 ms, or a failing store) or drains, requests are refused
  `err busy` and the pools wait.
- **Quick pairing.** Pools per `(initial, increment, rated)`. A wave every 2 s
  (`lobby.wave_ms`), or at once when a pool holds 20 seeks. Each wave pairs with
  `arena_core::pairing`: the rating window is +-50 widening linearly to +-500 over 30 s; the
  last opponent is avoided until one side has waited 60 s; in a casual pool two seekers who both
  ask for the same colour never pair, and the colours follow the wishes, then the opposite of the
  colour each played last, then the longer wait. **A rated pool takes no colour wish**: `col` is
  ignored and each pair's colours are a fair coin flip (D-61), so neither side can choose white
  or arrange colours with a partner. A seek that finds nobody leaves after `lobby.seek_ttl_ms` (120 s, `seek-end`
  `expired`). The paired users' other seeks are cancelled. Lobby pairing works on ids: a paired
  user without an open socket still gets the game (and learns it from `hello.g`).
- **Same-network rule (D-60).** A rated pool never pairs two seeks from one address: the exact
  IPv4 address or the IPv6 /64 of the socket's peer (an IPv4-mapped IPv6 address counts as
  IPv4), hashed with the per-boot salt of the admission limits, so the lobby never sees an
  address. Not the IPv4 /24: carrier NAT puts thousands of strangers on one /24, while players
  at one home share the exact address. `lobby.same_network_rated` (default `true`; SIGHUP
  applies a change at the next wave) turns this part off, for a school or a club behind one
  NAT. Independently, a rated pool never pairs two seeks whose tickets carry the same `dh`
  (section 5.2). Casual pools apply neither rule. Candidates refused by either rule are counted
  in `arena_lobby_pairs_skipped_total{rule="network"|"device"}` (again in every wave the two
  keep waiting). A seek carries the address of the socket it was sent on; a repeated seek takes
  the newest. The server sits behind no proxy (D-29), so the peer address is the player's.
- **Ratings** used for pairing and shown in `full` come from a cache of `Reader::rating` (10 s,
  250 ms read timeout); a user without a rating row is seeded from the ticket's `rh` (D-09) as
  provisional. The stored rating wins for a known user. A result written just now may not be in
  the cache yet: the first pairing right after a game can use the old number (display and window
  only; the archive transaction always uses the stored rating).
- **Friend challenges.** `challenge` creates a link: 128 random bits as 32 hex digits
  (`token`, secret), valid 30 min (`lobby.challenge_ttl_ms`), accepted once. Expiry is swept by
  the wave tick; an expired link is refused at once even before the sweep. The creator cannot
  take their own link. With `to` only that user can accept; a `to` equal to the creator is
  ignored. `col` is the creator's colour (`r` = coin flip). The portal delivers the link; the
  server does not notify `to`. Rated challenges are allowed.
- **Rematch (D-50).** Strictly 1 against 1: the two players of a finished game may play it again
  with the colours swapped, the same time control and rated flag. The slot opens only when the
  shard reports that the game's `End` record is **committed** (`Notice::EndDurable`), so the
  rematch's `Create` can never commit before the old game's `End`; until then every rematch frame
  is `err no-rematch`. The slot lives `lobby.rematch_window_ms` (120 s) from that moment, an
  offer `lobby.rematch_ttl_ms` (60 s), and at most `lobby.max_rematches` (20,000) slots exist
  (a user keeps only the slot of their latest game; a slot that cannot be opened is simply
  missing). `rematch-offer` stores the offer and tells both players (`rematch on:true`);
  an offer while the opponent's is open, or `rematch-accept`, creates the game (`start` to both;
  a second accept, from another socket too, is `no-rematch`). A decline ends the offer and the
  decliner's opponent may not offer this game again (`cooldown`); declining one's own offer
  withdraws it (`why: "cancel"`). An open offer is cancelled (`why: "playing"`) when either
  player gets a game, a seek or a challenge. A player in a live game gets `already-playing`.
  Offers and accepts spend `lobby.rate_per_min`; declines are free. Slots are memory only: a
  restart forgets them, which is safe because no game exists until its `Create` commits.
- **Not in v1.** No lobby listing or diff subscription. A portal that wants to show open seeks
  uses `GET /api/v1/live` (counts only). No arena tournaments, no `kick` route (revoke for a
  short time and lift it).

## 8. Public HTTP and the viewer (TLS listener, `public.rs`, `season_task.rs`, `viewer.rs`)

Unauthenticated, on the TLS listener next to `/ws` and `/watch` (D-54). `GET` and `HEAD` only
(other methods `405`), `Access-Control-Allow-Origin: *` without credentials, errors as in
section 6 (`{"code","message"}`). Every answer comes from memory: the live list and the
leaderboards are rendered into shared bytes by tasks, the season standings by the season fold,
and finished games from a bounded cache (`pub.game_cache`, 2,048) whose misses take one store
read at a time (`pub.read_concurrency` 1, 250 ms wait, then `503 busy`). The season folds read
through their own single connection, so a replay at start never delays a cache miss
(`archive_answer.permits + pub.read_concurrency + 1 < store.readers`, default 6).

- **Limits.** Per network (IPv4 /24, IPv6 /48): `pub.rate_per_s` 100, burst 300, then `429` with
  `Retry-After` (networks beyond the size of the bucket table share one overflow bucket);
  overall `pub.global_rate_per_s` 1,000, then `503`. At most `pub.max_http_conns` (2,000) open
  connections that have not upgraded, counted apart from players and guests (`503`,
  `Connection: close`). HTTP keep-alive: 15 s idle, 100 requests per connection, an 8 KiB
  request head, 120 s per connection.
- **Viewer.** `GET /` serves the spectator pages (D-55), `/assets/{file}` and `/i18n/{file}` their
  files, all embedded in the binary, with a strong `ETag`, `Content-Security-Policy` (`default-src
  'self'`, no inline script or style, `frame-ancestors` from `spectate.frame_ancestors`),
  `X-Content-Type-Options: nosniff` and `Referrer-Policy: no-referrer`. Hash routes: `#/` live
  games, `#/watch/{id}`, `#/game/{id}` (replay), `#/leaderboard/{perf}`, `#/seasons`,
  `#/season/{id}`; `?lang=vi|en`.

| Path | Answer |
|---|---|
| `/pub/v1/live` | `{"updated_ms","games":[{"id","w":{"u","name","r"},"b":{...},"init","inc","ply","last_move_age_ms"}]}`: rated games in progress, at most `pub.live_limit` (100), highest average rating first, rendered at most once a second; `init`, `inc` in centiseconds. |
| `/pub/v1/leaderboard/{perf}` | `{"perf","updated_ms","min_games","players":[{"rank","u","name","r","rd","games"}]}`: the top 100 with at least `pub.lb_min_games` (20) games, `rd <= pub.lb_max_rd` (110) and a game in the last `pub.lb_active_days` (30); refreshed every `pub.lb_refresh_s` (60 s). |
| `/pub/v1/games/{id}` | The archived game of section 6 plus `wn`, `bn` (names); rated games only, else `404` (cached 5 s); `Cache-Control: public, max-age=86400, immutable`. |
| `/pub/v1/seasons` | `{"seasons":[{"id","name","perf","start_ms","end_ms","final"}]}`. |
| `/pub/v1/seasons/{id}/standings?limit=` | `{"season":{...},"rules":{"min_games","min_opponents","max_rd","active_days","pair_day_cap","min_plies","sessions":["tue 20:00-22:00",...],"time_control":"5+3"\|null,"excluded":<count>,"void":[{"from_ms","to_ms","reason"}]},"final","updated_ms","revision","eligible":[{"rank","u","name","r","rd","games","opponents"}],"progress":[{"u","name","r","rd","games","opponents","active"}]}`; `limit` 1 to 500 (default 100) for each list; `503 warming` until the fold caught up after a start. |
| `/pub/v1/seasons/{id}/players/{user}` | `{"season","final","updated_ms","rank"\|null,"u","name","r","rd","games","opponents","active"}`; `404` for a player with no counted game. |

**Season standings (D-56, D-62).** A `[[season]]` block in the config defines a season (`id`,
`name`, `perf`, `start_ms`, `end_ms` and its rules); its rules must not change once it started,
except `exclude` and `void` (below). A game counts when it is rated, in the season's perf, at
the season's exact `time_control` if one is set (`"5+3"`: 5 minutes plus 3 seconds a move),
started at or after `start_ms` and ended before `end_ms`, did not start inside a void window,
started inside one of the `sessions` if any are set (weekly windows of local time,
`day HH:MM-HH:MM`, start inclusive, end exclusive, an end not after the start on the next day:
`"sat 23:00-01:00"`; no daylight saving), came from quick pairing (not a friend challenge or a
rematch), has at least `min_plies` plies, is not self-play, involves no player of `exclude`
(the game is removed for both sides), and its two players have not already played
`pair_day_cap` counted games that local day (`day_offset_ms`, default UTC+7). `exclude` and
`void` may change while running: SIGHUP applies them and the season is folded again from the
start with them (the previous standings are served until then, then a new `updated_ms`); a
change of any other field is refused until a restart, and so is an amendment of final standings
unless the block sets `amend_final = true`. `revision` counts the amendments the standings were
folded with. Excluding a player also removes the games their opponents played against them,
which can take an opponent below `min_games` or `min_opponents`. The standings publish the sessions, the
clock, the number of excluded players (not who) and the void windows with their reasons. The score is a season Glicko-2
rating replayed from 1500 over the counted games in archive order. A player is eligible with at
least `min_games` counted games against `min_opponents` different opponents, `rd <= max_rd` and a
counted game in the last `active_days`. Order: rating, then more games, then lower RD, then user
id. `final` becomes true 60 s after `end_ms`, once no game that ended before `end_ms` is still
waiting to be archived and the fold has read every archived game. A game of the window archived
after that (a store outage at the end of the season) is folded in, rebuilds the final standings
with a new `updated_ms` and counts in `arena_season_late_rows_total`. The standings are recomputed from the archive at every start, never stored.

