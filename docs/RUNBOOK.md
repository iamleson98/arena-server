# Runbook

How to deploy, run, watch and recover the arena server on its own box. Design:
`docs/ARCHITECTURE.md` (6.1 is the as-built persistence wiring), decisions: `docs/DECISIONS.md`.
Files: `deploy/arena.service`, `deploy/sysctl.d/99-arena.conf`, `deploy/nftables.conf`,
`deploy/arena.toml`, `deploy/scripts/backup.sh`. No Docker, no Cloudflare proxy for the
WebSocket host (D-29): one binary, one SQLite file, systemd.

The unit, the sysctl file and the firewall were written for a Linux VPS and have not been run on
one yet: on the first deploy run `systemd-analyze verify` and `systemd-analyze security arena`,
read the first start's log, and record what you changed here.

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
   - the certificate chain and key in `/etc/arena/tls/` (0640 root:arena), from your ACME client.
   - the portal's ticket public key (hex) goes into `[[auth.keys]]` in `arena.toml`.
   - `/etc/arena/api.key` for the portal's REST calls (`openssl rand -hex 32`, 0640 root:arena;
     section 10).
6. **Config.** `install -m 0640 -g arena deploy/arena.toml /etc/arena/arena.toml`, then edit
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
systemctl restart arena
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
release that bumps `SCHEMA_VERSION` must say so; before installing one, copy the newest backup
aside (section 6). To go back past a schema bump, restore that copy (the games played since are
lost).

## 3. Certificates and keys without a restart

`systemctl reload arena` (SIGHUP) re-reads the certificate, key, ticket keyring and resume keys.
All files are validated first and swapped together: if any one is bad, nothing changes and the log
says `reload failed, nothing was changed`. Open sockets keep their old session; new handshakes
use the new certificate. ACME hook: `deploy-hook = systemctl reload arena`.

- **Ticket key rotation:** add the new `[[auth.keys]]` entry, reload, switch the portal to it,
  remove the old entry after 60 s plus the skew, reload.
- **Resume key rotation:** move the current key to `auth.resume_key_previous_file`, put a new
  one in `auth.resume_key_file`, reload; remove the previous after `auth.resume_ttl_ms`.
- Other keys (limits, store, journal, backup) need a restart.

## 4. Start, stop, crash: what happens

| Event | Server | Players |
|---|---|---|
| `systemctl stop/restart` (SIGTERM) | not ready, `reconnect` to every socket (spread 0.5 to 15 s), shards snapshot every live game, final journal flush, TRUNCATE checkpoint, exit 0 (about 10 s; the unit allows 45 s) | reconnect with their resume token or a new ticket, resubscribe, `full` shows the game |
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
| `arena_ready` | 0 for over a minute | starting, draining, store failing over 30 s, or a core task died |
| `arena_store_journal_age_ms` | over 250 (warn), over 2000 (page) | the writer is behind: new games, then new sockets, are shed |
| `arena_store_down`, `arena_store_consecutive_failures` | any 1 / rising | the store is failing (section 7) |
| `arena_store_commit_ms_bucket` | p99 over 10 ms at 20k moves/s (D-17) | writer or disk slow |
| `arena_store_quarantined_total`, `arena_store_quarantined_games_total` | any increase | an item that can never be stored; its game is missing from the archive (D-31); the log names the game id |
| `arena_store_rating_failures_total` | any increase | an archived game whose rating update was refused |
| `arena_rotation_pending_seconds` | over 40 | rotation stuck (two periods): the journal grows; the log says why |
| `arena_rotation_failures_total`, `arena_rotation_last_stall_ms` | rising / over 100 (D-17b) | a snapshot could not be captured / the old-table delete stalls the writer |
| `arena_wal_bytes`, `arena_checkpoint_failures_total` | WAL over 256 MB | checkpoints are not keeping up (a long reader blocks TRUNCATE: `arena_checkpoint_busy_total`) |
| `arena_backup_last_unix_s` | older than 2 intervals; `arena_backup_failures_total` rising | no recent backup |
| `arena_games_live`, `arena_conn_sockets` | near the configured caps | capacity (`docs/CAPACITY.md`) |
| `arena_conn_refused_total{reason="shed"}`, `{reason="global_cap"}` | sustained | shedding or full |
| `arena_game_panics_total`, `arena_conn_task_panics_total` | any increase | a bug: a game was aborted, a socket task died |

Also alert on the box: disk free (section 7), memory against `MemoryMax=10G`, and the
open-file count against `LimitNOFILE`.

## 6. Backups and the restore drill

The server writes a consistent online copy every `backup.interval_s` (default 1 h) into
`backup.dir` as `arena-YYYYMMDD-HHMMSS.db` (mode 0600, directory 0700), keeps the newest
`backup.keep` (24), and pauses TRUNCATE checkpoints while it copies; play continues (D-33). A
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
3. after 30 s: `/readyz` is 503 and `arena_store_down` is 1 (alert here);
4. the moment a write succeeds again everything clears by itself. `end` frames (the game's result)
   are held until the game is durable, so no result is announced that a crash could undo.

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

## 9. Revoking a user

The deny list lives in memory (`ConnCtx::revoke_user`, D-26). It refuses the user's tickets and
resume tokens with 4403 and closes their live sockets with 4403 (the client must not reconnect).
Call the REST API of the admin listener (needs `api.key_file`; `docs/PROTOCOL.md` section 6):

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
own channel or lose on time). **A restart forgets every ban**: repeat the call after it, and make the portal stop issuing tickets for the user (a ticket lives 60 s, a
resume token 15 min, a session at most 4 h; the ban covers all three). The deny list holds
`auth.revocation_cap` (10,000) users; a full list answers `503 full`. A short ban (a minute)
followed by `DELETE` is the "kick".

## 10. The REST API key

`api.key_file` names a file with at least 32 visible characters: `openssl rand -hex 32 >
/etc/arena/api.key; chmod 0640; chown root:arena`. Unset, `/api/v1` is not served at all
(`/healthz`, `/readyz` and `/metrics` stay). The key is read at start and checked by `arena
--check`; rotating it takes a restart (give the portal the new key first, it is the same
string in both places). The admin listener is plain HTTP and `/metrics` has no key: keep
`listen.admin_addr` on loopback and, if the portal is on another box, put a TLS proxy of your own in
front of `/api/v1/` only. Watch `arena_lobby_*` (`seeks`, `challenges`, `refused_total{code}`,
`queue_full_total`, `create_failed_total`) for the lobby.
