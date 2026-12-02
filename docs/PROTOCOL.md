# Wire protocol v1: game messages

Rust is the source of truth: `crates/arena-server/src/wire.rs` (frames),
`crates/arena-server/src/shard/types.rs` (windows, caps), `src/auth.rs` (tickets) and `src/conn.rs`
(socket). Sections 1 to 4 are the messages of a game; section 5 is the socket lifecycle (upgrade,
authentication, heartbeat, close codes). Lobby, seeks, chat, rating deltas and REST come with later
slices.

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
| `sub` | `{"k":"game","id":"<g>"}` | Join as player (the ticket's user is one of the two) or spectator. Answered with `full`. A socket holds **at most 16** subscriptions (each is a spectator seat on that game's shard): a 17th game is answered `err capacity` with that game's id, and subscribing again to a game already held is free (a fresh `full`). Other `k` values belong to later slices and are ignored here. |
| `unsub` | `{"k":"game","id":"<g>"}` | Leave. A player leaving counts as gone. Always works for a game the socket subscribed to, even if the server's per-socket cache forgot its handle; leaving frees the seat (and one of the 16). A game that finished and left memory still counts until the client unsubscribes. |
| `move` | `{"g","u":"e2e4","l"?:<lag_cs>,"v"?:<seen_v>}` | `l` is the client's lag claim in centiseconds, capped by the server at `min(claim, RTT, 100)`. `v`, if present, must not predate the last **move** event of the game (offers and other events do not make a move stale), else `err stale` plus a `full`. |
| `resign`, `abort`, `draw-offer`, `draw-accept`, `draw-decline`, `claim-draw`, `flag`, `claim-abandon` | `{"g"}` | See section 4. |
| `resync` | `{"g","v"}` | Always answered with `full`. |

## 3. Server to client

| `t` | `d` | Notes |
|---|---|---|
| `start` | `{"g","col":"w"\|"b"}` | A game was created for you. Sent only after the game's `Create` journal record is committed (so a restart never forgets a game the player was told about). |
| `full` | `{"g","v","rated","w":P,"b":P,"moves":"e2e4 e7e5","c":{"w","b","init","inc","run":"w"\|"b"\|null,"ts"},"st","res","off":"w"\|"b"\|null,"spec":<n>}` | `P = {"u":name,"r":rating,"on":bool}`. `c.w` and `c.b` are exact at `ts`; when `run` is set that side counts down from `ts`. `st` is `started` or the end status, `res` the PGN result token. |
| `move` | `{"g","v","u","s","c":{"w","b"},"ts"}` | Broadcast to players and spectators; it is also the mover's ack. `c` is the stored clock **after** the move (compensation and increment applied). |
| `clock` | `{"g","c":{"w","b"},"run","ts"}` | A correction, not a ticker: sent when a recovered game's clock resumes. |
| `offer` | `{"g","v","k":"draw","by":"w"\|"b","on":bool}` | `on:false` clears the offer of `by` (declined, or the opponent moved). |
| `presence` | `{"g","w":bool,"b":bool,"claim"?:<secs>}` | `claim` is present while exactly one side is away in a started game: seconds until the present side may `claim-abandon` (`0` = now). |
| `end` | `{"g","v","st","res","c":{"w","b"}}` | `st`: `mate`, `resign`, `stalemate`, `draw`, `repetition`, `fifty`, `insufficient`, `timeout`, `outoftime`, `aborted`, `noStart`, `abandon`. `res`: `1-0`, `0-1`, `1/2-1/2`, `*`. Rating changes follow in a later message (TBD, the writer computes them). |
| `reconnect` | `{"after_ms"}` | The server is draining: reconnect after the delay. |
| `err` | `{"g"?,"c":"<code>","m":"<text>"}` | `c` is stable and localised by the client; `m` is English debugging text. |

Error codes: `gone` (unknown, finished-and-evicted or reused game handle), `notplayer`, `over`,
`turn`, `illegal`, `badmove` (unparsable move), `stale`, `paused` (clock paused after a restart),
`tooearly` (resign or offer before ply 2), `offerpending`, `nooffer`, `notabortable` (ply >= 2),
`noclaim`, `cooldown` (offered again within 20 plies of an offer that was declined),
`notflagged`, `claimearly`, `present` (opponent is connected), `away` (the socket was marked
away; resubscribe), `displaced` (another socket of the user took over: this one now only
watches), `busy` (draining), `capacity` (a game's spectator cap, or the socket's 16
subscriptions).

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
  answer `err gone`.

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
   `{"t":"hello","d":{"v":1,"u":"<user id>","name":"<name>","resume":"r1...","exp":<unix ms>,"ts":<unix ms>,"hb":10000,"idle":30000}}`.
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

Clock rules: the server accepts a ticket while `iat <= now + 5 s` and `now <= exp + 5 s` (5 s of
portal-to-server clock skew, configurable up to 30 s) and refuses `iat` earlier than **boot minus
5 s** (the replay set does not survive a restart). The `jti` is remembered until `exp` plus the
skew; the set holds 1,000,000 ids and refuses new tickets beyond that. Issue tickets only when
the player is about to connect; 30 s lifetimes are enough.

### 5.3 Resume token

After any successful login the server issues an HMAC-SHA256 token (`r1.` + hex) over the user,
name, rating hint, expiry and a random nonce. It is opaque to the client. It is valid 15 minutes,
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
  players of live games with the maximum delay; later ones are ignored).

