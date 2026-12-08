# Runbook

How to deploy, run, watch and recover the arena server on its own box. Design:
`docs/ARCHITECTURE.md` (6.1 is the as-built persistence wiring), decisions: `docs/DECISIONS.md`.
Files: `deploy/arena.service`, `deploy/sysctl.d/99-arena.conf`, `deploy/nftables.conf`,
`deploy/arena.toml`, `deploy/scripts/backup.sh`, `deploy/scripts/acme-deploy-hook.sh`. No Docker, no Cloudflare proxy for the
WebSocket host (D-29): one binary, one SQLite file, systemd.

The unit, the sysctl file and the firewall were written for a Linux VPS and have not been run on
one yet: on the first deploy run `systemd-analyze verify` and `systemd-analyze security arena`,
read the first start's log, and record what you changed here. Two things in the unit are
deliberately unproven: `Type=notify` (the binary sends `READY=1` after recovery; if the unit sits in
`activating` until `TimeoutStartSec`, check `NOTIFY_SOCKET` reaches the process and fall back to
`Type=simple`) and the absent `MemoryDenyWriteExecute=yes` (try it once: add it, start, serve a
game, keep it only if everything works).

## 1. Prepare the box (once)

1. **DNS.** A DNS-only A (and AAAA) record from the WebSocket host name straight to the VPS. No
   proxy: behind one every client shares one address and the per-address and per-network limits
   misfire.
2. **User and directories.**
   ```
   useradd --system --home-dir /var/lib/arena --shell /usr/sbin/nologin arena
   install -d -m 0750 -o root -g arena /etc/arena /etc/arena/tls
   ```
   `/var/lib/arena` (database, backups) is created 0700 by the unit (`StateDirectory`).
3. **Kernel.** `install -m 0644 deploy/sysctl.d/99-arena.conf /etc/sysctl.d/ && sysctl --system`.
4. **Firewall.** 443 and ssh only (`deploy/nftables.conf`). Validate with `nft -c -f` and keep a
   second ssh session open until a fresh connection works. The game port is not connection
   tracked (`notrack`).
5. **Secrets** (never in `arena.toml`, which holds paths):
   - `/etc/arena/resume.key`: `openssl rand -hex 32 > /etc/arena/resume.key`, mode 0640
     root:arena.
   - the certificate chain and key in `/etc/arena/tls/` (`fullchain.pem`, `privkey.pem`, 0640
     root:arena), from your ACME client **using the DNS-01 challenge** (see "Certificates" below).
   - the portal's ticket public key (hex) goes into `[[auth.keys]]` in `arena.toml`.
   - `/etc/arena/api.key` for the portal's REST calls (`openssl rand -hex 32`, 0640 root:arena;
     section 10).
6. **Certificates (ACME, DNS-01).** The firewall keeps port 80 closed and the server listens on
   nothing but 443, so HTTP-01 (needs 80) and TLS-ALPN-01 (needs 443, which the process owns)
   cannot work; DNS-01 needs no inbound port and the host stays DNS-only. Use certbot with the
   DNS plugin of your registrar (or `lego`) for the WebSocket host name, then install the deploy
   hook so every renewal reaches the server:
   ```
   install -m 0755 deploy/scripts/acme-deploy-hook.sh /etc/letsencrypt/renewal-hooks/deploy/arena.sh
   certbot certonly --dns-<provider> -d play.example.org      # first issue
   /etc/letsencrypt/renewal-hooks/deploy/arena.sh /etc/letsencrypt/live/play.example.org   # first install
   ```
   The hook copies `fullchain.pem` and `privkey.pem` to `/etc/arena/tls` as 0640 root:arena
   (certbot's own directory is root only and the service user cannot read it), then runs
   `systemctl reload arena`, which sends SIGHUP: the server validates the pair and swaps it
   without dropping a socket. If you prefer HTTP-01 instead, you must add `tcp dport 80 accept`
   to `deploy/nftables.conf` and run certbot `--standalone` with `--http-01-port 80` only for the
   renewal; that opens a port for the sake of a certificate, which is why DNS-01 is the choice here.
7. **Config.** `install -m 0640 -g arena deploy/arena.toml /etc/arena/arena.toml`, then edit
   (host names, origins, key). Every key: ARCHITECTURE 8.2; any key can be set from the
   environment as `ARENA__SECTION__KEY` (a drop-in `Environment=` line).

## 2. Deploy and roll back

The owner runs releases by hand.

```
cargo build --release -p arena-server                       # on the box or a matching builder
install -m 0755 target/release/arena /usr/local/bin/arena.new
/usr/local/bin/arena.new --config /etc/arena/arena.toml --check     # config and key files
cp /usr/local/bin/arena /usr/local/bin/arena.prev                  # the rollback copy
mv /usr/local/bin/arena.new /usr/local/bin/arena
systemctl restart arena                                             # returns once READY=1 (recovered)
curl -fsS http://127.0.0.1:9090/readyz                              # 200 once recovered
journalctl -u arena -o cat | tail -n 30                             # "recovery complete"
```

`systemctl restart` is a graceful stop (every client gets `reconnect` with a random delay, the
journal is flushed) followed by a start that recovers the live games: players lose nothing but a
few seconds, and clocks are paused while their owner is away (restart rule). Deploy in a quiet
hour anyway.

**Rollback:** `mv /usr/local/bin/arena.prev /usr/local/bin/arena && systemctl restart arena`.
That is safe unless the new release changed the database schema: an older binary refuses a newer
schema (`database schema version N is newer than the supported M`, the unit stays failed). A
release that bumps `SCHEMA_VERSION` (a new file in `crates/arena-store/migrations/`, such as
`0003_ban.sql`) must say so. **Before installing one, take a fresh backup** and copy it aside
(section 6): the new binary migrates the database at its first start, and the only way back
past a schema bump is restoring that copy (the games played and the bans set since are lost).

## 3. Certificates and keys without a restart

`systemctl reload arena` (SIGHUP) re-reads the certificate, key, ticket keyring and resume keys,
then applies `lobby.same_network_rated` and each season's `exclude` and `void` lists (section
12) from the configuration file (the only other settings a reload changes). All files are validated first and swapped together: if any one is bad, nothing
changes and the log says `reload failed, nothing was changed`. Open sockets keep their old session; new handshakes
use the new certificate. ACME: `deploy/scripts/acme-deploy-hook.sh` copies the renewed files to
`/etc/arena/tls` and reloads (section 1, step 6).

- **Ticket key rotation:** add the new `[[auth.keys]]` entry, reload, switch the portal to it,
  remove the old entry after 60 s plus the skew, reload.
- **Resume key rotation:** move the current key to `auth.resume_key_previous_file`, put a new
  one in `auth.resume_key_file`, reload; remove the previous after `auth.resume_ttl_ms`.
- Other keys (limits, store, journal, backup) need a restart.

## 4. Start, stop, crash: what happens

| Event | Server | Players |
|---|---|---|
| `systemctl stop/restart` (SIGTERM) | not ready, `reconnect` to every socket (spread 0.5 to 15 s), shards snapshot every live game, final journal flush, TRUNCATE checkpoint, exit 0 (duration at the goal size not measured yet, `docs/CAPACITY.md`; the unit allows 45 s). A backup copy in progress is cancelled, never awaited. Exit is non-zero when the final flush lost records (the store was down: `shutdown could not flush everything` in the log) | reconnect with their resume token or a new ticket, resubscribe, `full` shows the game |
| crash, `kill -9`, OOM, power loss | the next start recovers from the journal (`journal read` and `recovery complete` in the log) | same; moves acked more than about 25 ms before the crash are back (an OS crash: up to about 1 s) |
| a core task dies (`a core task ended`) | not ready, one best-effort flush, exit 1; systemd restarts it (2 s) | as a crash |
| 5 failed starts in 5 minutes | the unit stays `failed` (`StartLimitBurst`) | the game is down: read the log (section 8) |

After a start every client returns at once: for 90 s the per-network connection rate is 5 times
higher (`limits.storm_window_ms`). The first minutes show a spike of `arena_conn_refused_total`.
Recovery time is proportional to the journal (at most about two rotation periods of records) and
the live games; the log line `journal read` shows the counts. Games that cannot be rebuilt are
ended `aborted`, unrated and archived (`arena_game_recover_aborted_total`); games whose end was
journaled but not archived are archived at start (`arena_start_repaired_games`).

A second instance on the same database is refused (`the database is locked by another instance`):
check for a stray process before blaming the file.

## 5. What to watch

`GET http://127.0.0.1:9090/metrics` (Prometheus text, loopback only), `/healthz` (process is up),
`/readyz` (200 only when recovered and able to persist). Logs are JSON on stdout (journald).

| Series | Page when | Meaning |
|---|---|---|
| `arena_ready` | 0 for over a minute | starting, draining, store failing or a write not returning for over 30 s, or a core task died |
| `arena_store_journal_age_ms` | over 250 (warn), over 2000 (page) | the writer is behind: new games, then new sockets, are shed |
| `arena_store_down`, `arena_store_consecutive_failures` | any 1 / rising | the store is failing (section 7) |
| `arena_store_commit_ms_bucket` | p99 over 10 ms at 20k moves/s (D-17) | writer or disk slow |
| `arena_move_handle_us_bucket` | p99 over 10 ms (10000 us) | a shard is slow: the time from picking up a batch holding a move to enqueueing its frames (not the journal commit, not the socket read) |
| `process_resident_memory_bytes`, `process_cpu_seconds_total` | memory growing without more sockets / CPU near the cores | Linux only, read from `/proc/self` |
| `arena_store_quarantined_total`, `arena_store_quarantined_games_total` | any increase | an item that can never be stored; its game is missing from the archive (D-31); the log names the game id |
| `arena_store_rating_failures_total` | any increase | an archived game whose rating update was refused |
| `arena_rotation_pending_seconds` | over 40 | rotation stuck (two periods): the journal grows; the log says why |
| `arena_rotation_failures_total`, `arena_rotation_consecutive_failures`, `arena_rotation_last_stall_ms` | rising / at `journal.rotation_escalate_after` (5: new games are shed) / over 100 (D-17b) | a rotation attempt failed (a snapshot could not be captured, the store refused `begin` or `finish`, or a live game's record could never be stored) / the old-table delete stalls the writer. A rotation failure alone does not shed or unready the server until the limit |
| `arena_wal_bytes`, `arena_checkpoint_failures_total`, `arena_checkpoint_stalled_periods` | WAL over 256 MB / any / above 0 | checkpoints are not keeping up (a long reader blocks TRUNCATE: `arena_checkpoint_busy_total`); the stall gauge counts watchdog periods (10 s+) without a completed checkpoint, and `store.checkpoint_failed_periods` failing ones in a row exit the process |
| `arena_disk_free_bytes` | below 20 percent of the volume | free space of the database's filesystem (a backup is skipped below 2 x database + `backup.min_free_bytes`) |
| `arena_backup_last_unix_s` | older than 2 intervals; `arena_backup_failures_total` rising | no recent backup (a failure includes a copy skipped for lack of free space) |
| `arena_games_live`, `arena_conn_sockets` | near the configured caps | capacity (`docs/CAPACITY.md`) |
| `arena_conn_refused_total{reason="shed"}`, `{reason="global_cap"}` | sustained | shedding or full |
| `arena_game_panics_total`, `arena_conn_task_panics_total` | any increase | a bug: a game was aborted, a socket task died |
| `arena_bans_unstored` | above 0 for over a minute | ban changes in force in memory that the store has not taken yet (the driver keeps writing them); a restart now would undo them (section 9) |
| `arena_start_bans_over_cap` | above 0 | the database held more bans in force than `auth.revocation_cap` at start: all are enforced, but new bans answer `503 full` until the gauge's excess ends or is lifted; raise the cap and restart |

Also alert on the box: disk free (section 7), memory against `MemoryMax=10G`, and the
open-file count against `LimitNOFILE`.

## 6. Backups and the restore drill

The server writes a consistent online copy every `backup.interval_s` (default 1 h, at least 5 min)
into `backup.dir` as `arena-YYYYMMDD-HHMMSS.db` (mode 0600, directory 0700), keeps the newest
`backup.keep` (24), and pauses TRUNCATE checkpoints while it copies; play continues (D-33). The
copy is flushed to disk before it is renamed into place. Before each copy the directory is pruned
to `keep - 1` files (with `keep = 1` there is no local copy while the next one is written: the
off-box copy is the safety net) and the copy is skipped, and counted in
`arena_backup_failures_total`, unless the filesystem has more than twice the database plus WAL size
and `backup.min_free_bytes` (1 GiB) free: a backup never fills the database's disk. How long a
copy takes at the expected database size has not been measured (`docs/CAPACITY.md`); a SIGTERM
cancels a copy in progress (its `.partial` file is removed by the next copy). A
backup holds the archive, the ratings **and** the journal tables, so the games live at that
moment are recoverable from it too.

**Off the box** (the owner's cron; a backup on the same disk is not a backup):
`17 * * * * arena ARENA_BACKUP_REMOTE=offsite:arena-backups /opt/arena/deploy/scripts/backup.sh`
checks that the newest copy is fresh, is SQLite and passes `quick_check`, then `rclone copyto`s it.
A non-zero exit means no good backup was shipped.

**Restore drill** (do it on a spare box or a laptop, before you need it, and after every schema
change):
```
sqlite3 arena-20261202-010203.db 'PRAGMA integrity_check; SELECT count(*) FROM game; SELECT count(*) FROM rating;'
mkdir -p /tmp/drill/data && cp arena-20261202-010203.db /tmp/drill/data/arena.db
ARENA__STORE__PATH=/tmp/drill/data/arena.db arena --config drill.toml    # drill.toml: no [backup] dir
#   log: "journal read" (live = games recovered), "recovery complete"
```
**Real restore** (database lost or corrupt): `systemctl stop arena`; move
`/var/lib/arena/arena.db`, `arena.db-wal`, `arena.db-shm` aside (keep them until it works);
`install -m 0600 -o arena -g arena <backup> /var/lib/arena/arena.db`; `systemctl start arena`.
Games ended after the backup are lost; players of games recovered from the backup find them at
the state of the backup.

## 7. The store fails; the disk is full

The driver (ARCHITECTURE 6.1) reacts to a failing write (disk full, I/O error, busy for too long)
without a restart:

1. at once: new games are refused (`err busy`) and new sockets of users without a live game get
   4503; games in progress and their players continue (moves are acked from memory);
2. every 5th failure the writer connection is rebuilt; retries back off up to 1 s;
3. after 30 s: `/readyz` is 503 and `arena_store_down` is 1 (alert here). The same happens when a
   single write does not return for 30 s (a hung disk): `journal_age` above 30 s counts as down;
4. a backlog after the outage is written in slices of `journal.max_batch_records` (50,000), so the
   catch-up does not stall the writer in one huge transaction;
5. the moment a write succeeds again everything clears by itself. `end` frames (the game's result)
   are held until the game is durable, so no result is announced that a crash could undo. The
   players of a game that ended during the outage stay "playing" until the same commit (D-59):
   their `seek`, `challenge` and rematch frames are `already-playing` (new games are refused
   anyway) and `hello.g` still names the finished game.

**Rotation failures** are not store outages: a failing `begin`/`finish` of the journal rotation, a
pass that cannot capture a snapshot, or a record of a live game that can never be stored are
retried with their own back-off (1 s doubling to 10 s). Players are not affected; the journal grows
and `arena_rotation_pending_seconds` alarms. After `journal.rotation_escalate_after` (5) failures
in a row new games are shed and an error is logged. A game whose records can never be stored (a
quarantined `Create`, look for `a journal record of a live game could never be stored`) keeps
failing every pass until it ends: find it by the game id in the log.

**Stopping during an outage.** SIGTERM while the store is down retries the final flush for
`journal.final_flush_timeout_ms` (10 s), then exits non-zero with the number of records lost
(records, ended games and anything still buffered). A write that never returns is not interrupted:
systemd's `TimeoutStopSec` ends it with SIGKILL and recovery runs at the next start.

**Disk full** (`SQLITE_FULL`): free space, nothing else. Delete old backups or logs
(`journalctl --vacuum-size=200M`, lower `backup.keep` and restart at the next window), or grow the
volume. The server continues by itself. Until then moves acked in the outage exist only in memory:
if the process dies meanwhile they are lost, so do not restart a failing server unless the cause
is the process. Prevent it: alert on free disk below 20 percent; a game is about 400 bytes in the
archive plus its `user_game` rows (an estimate: measure it, `docs/CAPACITY.md`), the WAL stays
below `store.checkpoint_truncate_above_mb`, and each backup is the size of the database.

**Fatal errors** (corruption, read-only file, newer schema, a missing file) end the process
(`fatal store error`); systemd restarts it, recovery meets the same error, and after five tries the
unit stays `failed`. Read the first error in `journalctl -u arena`, then restore (section 6) or
fix the permissions.

## 8. Troubleshooting

| Symptom | Look at |
|---|---|
| does not start: `refusing`/`open-file limit` | `LimitNOFILE` against `limits.max_sockets` (needs 2 per socket + 512) |
| does not start: `locked by another instance` | another `arena` process, a stale `systemctl` unit |
| does not start: config error | `arena --check --config ...`; key and certificate files readable by `arena` |
| `/readyz` 503 right after start | recovery still running (the admin port answers only afterwards) or the store failing (section 7) |
| players cannot connect, `shed` refusals | `arena_store_journal_age_ms`; the disk or a long `rotation stall` |
| many `4503` after a restart | the storm window and the handshake caps; they settle within minutes |
| WAL file keeps growing | a reader holding a transaction (`arena_checkpoint_busy_total`); never `cp` the database file while the server runs, use a backup |
| a user must be cut off now | section 9 |
| rated seeks wait for ever while casual ones pair (a school, a club, a LAN party) | the same-network rule (D-60): rated pools never pair one IPv4 address or IPv6 /64, nor one device (`dh`); `arena_lobby_pairs_skipped_total{rule="network"}` (or `"device"`) grows while they wait. Set `lobby.same_network_rated = false` and `systemctl reload arena` (no restart) to allow one address; the device rule stays |

## 9. Revoking a user

The deny list is checked in memory (`ConnCtx::revoke_user`, D-26) and stored in the database
(`ban` table, D-63): a ban survives a restart, and so does its lifting. It refuses the user's
tickets and resume tokens with 4403 and closes their live sockets with 4403 (the client must not
reconnect). Call the REST API of the admin listener (needs `api.key_file`; `docs/PROTOCOL.md`
section 6):

```
KEY=$(cat /etc/arena/api.key)
# ban for 24 hours (until_ms is Unix ms, in the future)
curl -fsS -X POST http://127.0.0.1:9090/api/v1/revoke \
  -H "Authorization: Bearer $KEY" \
  -d "{\"user\":\"12345\",\"until_ms\":$(( ($(date +%s) + 86400) * 1000 ))}"
# {"user":"12345","until_ms":...,"closed":1}      closed = sockets told to close
# lift it
curl -fsS -X DELETE http://127.0.0.1:9090/api/v1/revoke/12345 -H "Authorization: Bearer $KEY"
# {"user":"12345","cleared":true}
```

A game the user is in keeps running (the clock decides it; they may resign through the portal's
own channel or lose on time). The answer comes once the ban is committed. `503 not-stored` means
the ban (or its lifting) is in force but not stored yet: the server keeps writing it and
`arena_bans_unstored` stays above 0 until it lands, but a restart before then would undo it, so
send the same call again (both calls are idempotent) and look at section 7. `503 busy` on these
routes means earlier changes are still waiting for the store and nothing changed. Make the portal
stop issuing tickets for the user as well (a ticket lives 60 s, a resume token 15 min, a session
at most 4 h; the ban covers all three). The deny list holds `auth.revocation_cap` (10,000) users;
a full list answers `503 full`. A start never drops a stored ban: with more of them in force than
the cap it enforces all, logs an error and sets `arena_start_bans_over_cap`, and refuses new
users until the list is below the cap (raise the cap). Ended bans are deleted at the next start. A short ban (a
minute) followed by `DELETE` is the "kick". A ban only blocks play: to remove a player from a
season's standings, disqualify them (section 12).

## 10. The REST API key

`api.key_file` names a file with at least 32 visible characters: `openssl rand -hex 32 >
/etc/arena/api.key; chmod 0640; chown root:arena`. Unset, `/api/v1` is not served at all
(`/healthz`, `/readyz` and `/metrics` stay). The key is read at start and checked by `arena
--check`; rotating it takes a restart (give the portal the new key first, it is the same
string in both places). The admin listener is plain HTTP and `/metrics` has no key: keep
`listen.admin_addr` on loopback and, if the portal is on another box, put a TLS proxy of your own in
front of `/api/v1/` only. Watch `arena_lobby_*` (`seeks`, `challenges`, `refused_total{code}`,
`queue_full_total`, `create_failed_total`, `rematches`, `rematch_games_total`,
`rematch_lost_total`, `pairs_skipped_total{rule}`, the `same_network_rated` gauge) for the lobby.

## 11. Load test (`arena-bot`)

`arena-bot` (`crates/arena-bot`) is both the load generator and the verifier: it plays real games
over TLS WebSockets (tickets from `auth::TicketSigner`, `seek` to `start` to `sub` to moves to
`end`), keeps its own ledger of every game (who played, each move it sent, each `move` frame it
received, the `end` frame) and afterwards checks the server's REST API, feed, ratings and
`/metrics` against that ledger. A run exits 0 only if nothing is wrong; otherwise it exits 1 with
the violations (JSON report plus a short text). It does not touch your production server: `run`
writes a configuration of its own (`arena-bot gen-config`: self-signed certificate, ticket
keyring, resume and API keys, empty data directory, loopback ports, admission limits and the
lobby rate limit raised so the run measures the server, not the per-network abuse limits) and
starts a **second** `arena` process on it. Stop the production server first when you soak on the
VPS, or the two compete for CPU and memory. To drive a server that is already running on another
machine instead, see section 11.5 (`--attach`).

### 11.1 Commands

```
cargo build --release -p arena-server -p arena-bot
ulimit -n 262144          # the bot needs one fd per socket, the server two; soak: LimitNOFILE or prlimit
BOT="./target/release/arena-bot run"; SRV="--server-bin ./target/release/arena"

$BOT games --games 600 $SRV --work-dir /var/tmp/s2 --duration-s 240 --report s2.json      # S2
$BOT crash --games 200  $SRV --work-dir /var/tmp/s4 --duration-s 0 --crash-after-s 60-120 --post-crash-s 60 --report s4.json   # S4, SIGKILL
$BOT crash --graceful ...                                                                  # S4, SIGTERM (a deploy)
$BOT slow  --games 200  $SRV --work-dir /var/tmp/s6 --slow-fraction 0.05 --duration-s 150 --report s6.json   # S6
$BOT storm --games 300 --sockets 900 $SRV --work-dir /var/tmp/s7 --storm-after-s 30 --storm-window-s 10 --report s7.json    # S7
$BOT idle  --sockets 3000 $SRV --work-dir /var/tmp/s1 --duration-s 60 --report s1.json     # S1
./target/release/arena-bot report s2.json s4.json ...                                     # text summary of reports
./target/release/arena-bot gen-config --out /var/tmp/cfg                                    # a config only
./target/release/arena-bot verify --ledger l.jsonl --admin 127.0.0.1:PORT --api-key-file /var/tmp/cfg/api.key   # re-check a ledger
```

Every size is a flag and an `ARENA_BOT_*` environment variable (`--games`, `--duration-s`,
`--sockets`, `--seed`, `--tc-mix 60+0:3,180+2:5,600+5:2`, `--think-median-ms`, `--plan-weights`
for resign/draw/abort/fool's mate/play on, `--reconnect-prob`, `--slow-fraction`, ...; `run --help`
lists them). One seed gives the same plans, moves and think times; only the network decides the
timing. `--ledger FILE` writes every game as JSON lines for forensics and `verify`.

**The full soak (D-20 goal), on the VPS, with the production server stopped:**

```
ulimit -n 262144
$BOT games --games 5000 $SRV --work-dir /var/tmp/soak --duration-s 14400 --drain-s 900 \
   --ramp-per-s 200 --think-median-ms 1500 --reconnect-prob 0.002 --report soak.json
$BOT crash --games 5000 $SRV --work-dir /var/tmp/soak-kill --duration-s 0 --crash-after-s 600-1200 --post-crash-s 600 --report soak-kill.json
$BOT crash --graceful --games 5000 ...        # the deploy: SIGTERM, every client reconnects
```

The bot runs on the same box as the server here, so it takes CPU from it: for a capacity number
run the bot from a second host (the bot spawns the server itself, so use the VPS for both only for
the reliability soak) and read the server numbers from the report, not from the bot's own load.
10,000 loopback sockets use 10,000 of the roughly 28,000 ephemeral ports of one source address;
beyond that add addresses or run a second bot host.

### 11.2 What it verifies

| | check | where it is tested |
|---|---|---|
| a | every game that got an `end` is archived with the same status and result, once, once in the feed, `seq` contiguous from 1 and equal to the game's `seq`; no archived game the bots never saw | `tests/corrupted.rs` (`a_*`) |
| b | every move acked more than the loss window (25 ms) before a kill is archived at its ply; archived moves equal what the views saw at the end, replay as a legal game that ends as archived, archived clocks equal the acked ones, nothing acked that no bot sent | `tests/corrupted.rs` (`an_acked_*`, `the_loss_window_*`, `an_archived_game_that_is_not_legal`, ...) |
| c | `v` strictly increasing per view (a `full` starts a new baseline), no gap, no frame after `end`, one `end`, views agree | `tests/corrupted.rs` (online checks of the ledger) |
| d | clocks never negative, the mover's never above its previous value plus the increment, the other side's unchanged | same |
| e | a rated game has exactly one rating change per side, equal to an independent Glicko-2 recomputation in commit order; the stored rows (and games count) of a sample of users equal it | `tests/corrupted.rs` (`rating_*`) |
| f | games created by the bots = games archived + games live on the server (`/api/v1/live`); none vanished | `a_game_that_vanished`, `a_game_the_server_does_not_account_for` |
| g | after a kill every game live at the kill ends normally or by a documented rule and is archived; `arena_game_recover_aborted_total` is 0; a SIGTERM stop has no loss window | `a_game_that_was_live_at_the_kill_*`, `games_the_server_could_not_recover`, `a_graceful_stop_*` |
| h | `/metrics` at the end: quarantined and panics 0, `store_down` 0, rating failures 0, journal age under 250 ms, rotation pending under 40 s | `tests/corrupted.rs` (`a_quarantined_item`, ...) |

`tests/e2e.rs` starts the real server in the test process, plays about 20 games over 40 sockets,
verifies them clean and checks that tampering with one recorded move makes `verify` fail.
Scenario failures that are not about games are listed as `FAILURE:` lines: sockets that did not
connect (S1), idle sockets closed during the hold (S1), clients that did not come back within 90 s
of a restart (S4) or `storm-deadline-s` of a storm (S7), a stalled socket that sends nothing and
is not closed with 4408 by the idle sweep (S6), and, with `--require-noisy-close`, a stalled
socket that keeps talking and is never closed (backpressure; whether the kernel's socket buffers
let the server's queue fill within the stall depends on the OS, so this check is off by default
and the report shows the number).

### 11.3 Pass criteria and what to watch

From `docs/ARCHITECTURE.md` section 1 and D-20: the goal number of games (5,000; 2,000 to 3,000 is
an acceptable first release) held for 4 hours with the move round trip p99 under 50 ms (the
report's `play.move_rtt`; that number includes the network, so over a real link read the wire as
`client.rtt.p50_ms` and the server as `server.move_handle_p99_ms`), `arena_store_journal_age_ms` p99
under 50 ms (`server.journal_age_max_ms` and `samples`), the server's own move handling p99 under 10 ms
(`server.move_handle_p99_ms`, from `arena_move_handle_us`: the shard's time from picking up a batch
with the move to enqueueing its frames; the wait for the journal commit is `commit_p99_ms`, the
socket read and the input queue wait are not included), **no violation in any
check above**, `kill -9` S4 at the goal size resuming every game (check g, `crash.reconnect_ms`,
`live_at_kill_outcomes`), and the graceful S4 reconnecting everyone. While it runs watch the table
in section 5; the bot's own progress line every 10 s shows sockets, open games, moves and the
round-trip p99. A run that fails on the bot's side (`parse_errors`, `mirror_errors`) is a bug in the
server's frames or the bot, never ignore it.

Numbers: the report holds per scenario the sockets (peak, handshakes per second, connect latency),
games, moves per second, the round-trip percentiles measured by the client, the server's RSS, CPU
seconds and WAL size (read from `/proc` of the child process, or, attached, from `/metrics` and an
optional `--server-stats-cmd`, section 11.5), `journal_age`, the commit latency and the server's own
move handling time (`server.move_handle_p50_ms`/`p99_ms`, bucket upper bounds from `/metrics`), and
the bot host itself (`client`: CPU, event-loop lag, WebSocket ping round trip). Record them in `docs/CAPACITY.md` with the box, the date and the
exact command only when a person ran them or the CI artifact (`stress-reports`) shows them;
nothing edits that file automatically and no run proves a capacity by itself (D-20: advertised
capacity is 60 % of the last step where every target held).

### 11.4 CI (`stress` job)

`.github/workflows/ci.yml` runs the job on every trigger after `test`, on `ubuntu-latest` only
(4 vCPU, 16 GB): S2 600 games for 4 min, S4 200 games with a SIGKILL and again with SIGTERM, S6
200 games with 5 % stalled readers, S7 300 games plus 900 idle sockets (1,500 in all) storming
within 10 s, S1 3,000 idle sockets. These sizes are what one shared runner carries without the
bot and the server starving each other (they run on the same machine); the schedule (nightly) uses
1,500 games, 6,000 idle sockets and 8 minutes. The reports and the server logs (secret-looking
strings stripped, the build fails if one is left) are uploaded as the `stress-reports` artifact;
the ledgers only when the job failed (`stress-ledgers`). `workflow_dispatch` takes the sizes and
the loss window as inputs. The runner numbers are indicative only: a shared VM says little about
the VPS.

The job's release build is also uploaded, right after it is built and before any scenario, as the
artifact `release-linux-x86_64` (14 days): `arena`, `arena-bot` and `SHA256SUMS`. Download it,
`sha256sum -c SHA256SUMS`, `chmod +x arena arena-bot` (a zip does not keep the executable bit).
`workflow_dispatch` with `scenarios: false` builds and uploads only (no scenario, no
`stress-reports`) for a quick deploy build; it still waits for the `test` job to finish, but runs
even when that failed, so read the `test` result before deploying such a build.

### 11.5 Load test against a remote server

`run games|slow|storm|idle` with `--attach` plays against a server that is already running (a VPS
or a test node), over its real TLS listener. The bot never starts, stops or kills it. `crash` is
local only (the bot would have to kill a process it does not own): for a node use
`deploy/scripts/vps-crash-test.sh`, below.

**Once, on the node and the bot host.** The bot signs its own tickets, so the node must trust a key
of the bot's:

```
arena-bot gen-config --out ~/botcfg     # writes ticket-signing.key (0600) and keyring.toml; prints both paths
# put the [[auth.keys]] block of keyring.toml into the node's /etc/arena/arena.toml next to the portal's key,
# then `systemctl reload arena` (SIGHUP re-reads the keyring). Remove it again when the testing is over.
scp node:/etc/arena/api.key ~/botcfg/node-api.key     # the REST key of the node
ssh -N -L 19090:127.0.0.1:9090 USER@node &            # the admin listener is plain HTTP on loopback: tunnel it
```

The node's abuse limits are per network and one bot host is one network: raise `limits.per_ip_sockets`,
`new_conn_per_s`, `new_conn_burst`, `handshakes_per_net`, `lobby.rate_per_min` and `api.rate_per_s`, and
set `lobby.same_network_rated = false` (or no rated bot game ever pairs), on a test node as the generated
`arena.toml` does (`arena-bot gen-config` writes one to copy from), and keep
`limits.max_sockets` above the run's sockets, or the run measures the limits and not the server. The
bot refuses a node that does not answer `/readyz`, whose REST key is wrong or that has games live.

**Commands** (`ulimit -n 65536` first; the bot needs one fd per socket):

```
BOT=./arena-bot
ATTACH="--attach https://arena.example.org --admin-url http://127.0.0.1:19090 \
  --api-key-file ~/botcfg/node-api.key --ticket-key-file ~/botcfg/ticket-signing.key --kid bot-1 \
  --ca-cert /etc/ssl/certs/ca-certificates.crt"       # a public CA; or the node's own certificate PEM
$BOT run games $ATTACH --games 600 --duration-s 240 --report s2.json --ledger s2.jsonl
$BOT run slow  $ATTACH --games 200 --duration-s 150 --slow-fraction 0.05 --report s6.json
$BOT run storm $ATTACH --games 300 --sockets 900 --storm-after-s 30 --report s7.json
$BOT run idle  $ATTACH --sockets 3000 --duration-s 60 --report s1.json
```

`--attach https://HOST[:PORT]` (443 by default; HOST is checked against the certificate and may be an
IPv4 address or a name, not an IPv6 address), `--admin-url http://HOST:PORT` (REST and `/metrics`),
`--api-key-file`, `--ticket-key-file` and `--kid` are required; exactly one of `--ca-cert FILE` (one
or more PEM certificates: the node's own, or a CA bundle) and `--insecure-skip-verify` (a self-signed
**test** node only: the run prints a warning, the report says `NOT CHECKED`, and anyone on the path can
read and change the traffic). `--server-bin` and `--work-dir` are refused. All other flags are the
ones of section 11.1. The bot picks a user id offset that no earlier run used (`--user-offset N` to
fix it), so a node that was played on before has no rating rows for the bot's users, and verifies
only the games archived after the feed position it read at the start; the same node can be driven
again and again without being emptied.

**Server numbers without `/proc`.** The server exports `process_resident_memory_bytes`,
`process_cpu_seconds_total` (Linux only, `USER_HZ` 100) and `arena_wal_bytes`; the report reads RSS,
CPU seconds and WAL size from them. `--server-stats-cmd 'CMD'` (run through `sh -c` every 5 s, 20 s
timeout) overrides them for an older server: it prints any of the `VmRSS:   N kB` line of
`/proc/PID/status`, the one line of `/proc/PID/stat` and `wal_bytes N`, for example

```
--server-stats-cmd 'ssh USER@node "pid=\$(systemctl show -p MainPID --value arena); grep VmRSS /proc/\$pid/status; cat /proc/\$pid/stat; echo wal_bytes \$(sudo -n stat -c %s /var/lib/arena/arena.db-wal)"'
```

What neither provides is `n/a` in the report.

**What is verified.** Checks a to h of section 11.2, in full, through the REST API and `/metrics`: the
archive, the feed, the ratings, the games the server still holds and the metrics all come from the
node, the ledger from the bot. Metrics counters are the node's totals since its start (a node that
quarantined something in an earlier run fails check h until restarted); histograms (commit latency,
move handling) are taken as the difference to the start of the run. The kill checks (b with a
kill, g) need a stop the ledger knows: the crash scenario (local) or the script below.

**S4 on a node: `deploy/scripts/vps-crash-test.sh`.** It runs `arena-bot run games --attach ...
--defer-verify --ledger L` in the background, sends `systemctl kill -s SIGKILL arena` over ssh
after `--crash-after-s` (`--graceful`: SIGTERM, the deploy), waits until `/readyz` answers again, lets
the bot finish and runs `arena-bot verify --ledger L --kill-at-ms T` with the time it read just
before the signal (the bot host's clock, like the ledger). The real kill comes later (the ssh and
`sudo` round trip, seconds on a far node), so T alone would be wrong in both directions: acks
between T and the real death would count as safe although the dying server never journaled them.
The bot therefore records, in the ledger, when each socket closed that it did not close itself
(close frame, EOF, reset; not its own deliberate reconnects or the close at the end of the run) and
how many sockets were open, once a second. For a SIGKILL `verify` takes as the death the first
close of the earliest **burst** at or after T: at least `max(20, 5 % of the sockets open at T)`
closes (never more than all of them) within 500 ms; single drops scattered around are not a death.
It puts acks into server incarnations by that moment, excuses the loss window
(`--loss-window-ms`, 25 ms) before it and prints `kill sent at T: the server died at D (+n ms)`. A
move the dying server acked but lost is resent by the bot after the reconnect and archived with its
own clock, so the ledger keeps the pre-death frame and the replayed one apart and the replayed one
is checked against the archive. With no burst after T (or a ledger written before closes were
recorded) T stands in for the death and `verify` says so. A `:graceful` (SIGTERM) stop is always
anchored at T: the server closes sockets over its drain period and loses no acked move. It **refuses to run without `--yes-this-is-a-test-node`**:

```
deploy/scripts/vps-crash-test.sh --yes-this-is-a-test-node --ssh USER@node --sudo \
  --attach https://arena.example.org --admin-url http://127.0.0.1:19090 \
  --api-key-file ~/botcfg/node-api.key --ticket-key-file ~/botcfg/ticket-signing.key --kid bot-1 \
  --ca-cert /etc/ssl/certs/ca-certificates.crt --games 2000 --duration-s 600 --crash-after-s 240 \
  --out-dir ~/s4-vps
```

It exits 0 only when the bot saw no scenario failure and `verify` found no violation; `run.json`,
`verify.json`, `ledger.jsonl` and `bot.log` stay in `--out-dir`. By hand: `arena-bot run ...
--defer-verify --ledger L`, stop the node yourself, note `date +%s%3N` just before, then `arena-bot
verify --ledger L --admin-url ... --api-key-file ... --kill-at-ms T[:graceful]` (ack and result times
in the ledger are put into server incarnations by that time).

**Reading the report.** `attach` names the node and whether its certificate was checked. `client` is
the bot host: `rtt` is a WebSocket ping to pong on one idle signed-in socket (the wire plus the
server's read loop), `cpu_fraction` the bot's average CPU over all its cores, `loop_lag` how late a
10 ms timer fired. **`bot_cpu_saturated: true`** (CPU above 85 % or lag p99 above 50 ms; the text
report adds a WARNING line) means the bot, not the server, limited the run: discard its latencies and
use a bigger or second bot host. `play.move_rtt` is what a player would see: the wire (`client.rtt`)
plus the server (`server.move_handle_*`, the shard's own time, recv to enqueue) plus the bot; a
`move_rtt` far above `client.rtt.p50_ms` + `move_handle_p99_ms` with a calm bot points at the server's
socket or journal path. `verify_deferred: true` means the run only played: run `arena-bot verify`.
Record a number in `docs/CAPACITY.md` only with its command, the node and the date, and only when
`bot_cpu_saturated` is false.

**Safety on a shared or production host.** The bot creates real users (`p<id>`), rated games, archive
rows and ratings on the node, and a run (and especially the crash script) holds the node at the limits
you set: **never run it against a node that serves customers without an agreed window, and prefer a
copy with its own empty data directory.** Bound what it can take from neighbours with a drop-in before
the run, and remove it after:

```
# /etc/systemd/system/arena.service.d/loadtest.conf
[Service]
CPUQuota=200%
MemoryMax=2G
```

(`systemctl daemon-reload && systemctl restart arena`; that restart is itself an outage.) `--ca-cert` is
the safe default; `--insecure-skip-verify` only for a self-signed node you control. The ticket key
and the node's API key are secrets: the bot never logs them, keep `ticket-signing.key` at 0600 and
delete the `[[auth.keys]]` entry from the node when the testing is over.

Not covered: IPv6, an admin listener behind HTTPS (tunnel it), the S4 crash driven by the bot itself,
and a node that other people are playing on (the bot refuses live games at the start and would count
theirs as unknown).

## 12. Running a season (D-56)

1. **Define it before it starts.** Add a `[[season]]` block to `arena.toml` (`id`, `name`, `perf`,
   `start_ms`, `end_ms` and the rules, PROTOCOL section 8), publish the rules to the players and
   restart the server (`systemctl restart arena`; recovery keeps every live game). Check
   `GET /pub/v1/seasons` lists it.
   For a cash-prize contest also set the contest rules (D-62): `sessions` (weekly windows of
   local time, `day_offset_ms` from UTC), `time_control` (the exact clock, `"5+3"`), and leave
   `exclude` and `void` empty:

   ```toml
   [[season]]
   id = "q1"
   name = "Qualifier 1"
   perf = "blitz"
   start_ms = 1767225600000
   end_ms = 1773273600000
   sessions = ["tue 20:00-22:00", "thu 20:00-22:00", "sat 20:00-22:30", "sun 15:00-17:00"]
   time_control = "5+3"
   ```

   `arena --check` refuses overlapping, empty or misspelled sessions and a clock that is not of
   the season's perf. **Always set `time_control` for a prize season:** the sessions only look
   at when a game was paired, so without it any clock of the perf counts, including clocks
   chosen to stretch a game far past the session's end.
2. **Never change the rules once `start_ms` has passed**, except `exclude` and `void` (step 3).
   The standings are recomputed from the archive at every start with the rules in the file: an
   edit rewrites the whole season, retroactively. A SIGHUP refuses such an edit and logs
   `season rules are frozen while running` with the fields; a restart would apply it, so revert
   the file. To correct an error, announce it, end the season and start a new one. The `id` must
   stay the same for the whole season.
3. **Disqualify a player, or void a span after an incident.** Both are edits of the season's
   block followed by `systemctl reload arena` (SIGHUP); no restart. Decide and record them as
   the organiser (who, when, why) before editing: the configuration file is the audit trail, so
   keep it under version control or copy it aside with each change.

   ```toml
   exclude = [12345]          # disqualified: none of their games counts, for either side
   [[season.void]]            # a server incident: games started in [from_ms, to_ms) never count
   from_ms = 1767700800000
   to_ms = 1767704400000
   reason = "server incident 2026-01-06 19:00-20:00 UTC"
   ```

   A void window matches on the game's **start** time: a game that started before the
   incident and was broken by it is not voided unless the window starts early enough. Set
   `from_ms` to the incident's start minus the longest possible game of the season (with
   `time_control = "5+3"`, 2 x (5 min + 3 s x the longest plausible number of moves), round
   up generously, for example 30 minutes) and `to_ms` to the incident's end.

   Excluding a player removes every game they played, so their opponents lose those games too:
   someone may fall below `min_games` or `min_opponents` and drop out of the ranking. Check the
   admin standings after the reload and announce it with the disqualification.

   Check with `arena --check`, then reload. The log shows (at warn) `season exclusions or void
   windows changed; folding the season again`; the season is folded from scratch with the new
   lists while the previous standings stay served (the admin standings say `replaying: true`),
   then `updated_ms` moves on and `revision` (the number of amendments applied) goes up by one.
   Once the standings are `final`, a reload refuses amendments (`the season's standings are
   final`): to correct a final table (an appeal upheld during the review week), add
   `amend_final = true` to the season's block with the change, reload, check `revision`, then
   remove `amend_final` again. The standings show the
   number of exclusions and the void windows with their reasons; the admin standings show
   `skipped.excluded` and `skipped.void` (games removed by them). Removing an entry and reloading
   reverses it the same way. To also stop a disqualified player from playing, ban them
   (section 9).
4. **During the season** watch `GET /api/v1/seasons/{id}/standings` (it also lists the players not
   yet eligible and what they miss) and `arena_season_late_rows_total`: anything above 0 means a
   game inside the window was archived after the standings went final, and they were recomputed.
5. **Before the trophy.** The standings are only final when `final` is `true` (60 s after
   `end_ms`, once every game of the window is archived). Then the organiser reviews the top
   players' games before announcing anything: download them as PGN
   (`GET /api/v1/users/{user}/games`, `GET /api/v1/games/{id}.pgn`, with move clocks), look for
   engine-like play, games against the same few opponents, opponents who lose quickly or
   resign at once, and new accounts that played mostly against the leader. The code limits
   farming (pair cap, minimum opponents, rematches and friend challenges do not count) but cannot
   rule out collusion between accounts: a disqualification is the organiser's decision, made
   from the games, and is announced with the reason. Keep a backup of the database taken after
   `final` (section 6) as the record.
