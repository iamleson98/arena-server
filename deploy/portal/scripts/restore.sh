#!/usr/bin/env bash
# restore.sh - put a verified snapshot in place of the live database.
#
#   sudo ./restore.sh --dry-run /var/backups/chess-arena/arena-20260101T120000Z.db
#   sudo ./restore.sh /var/backups/chess-arena/arena-20260101T120000Z.db
#
# What it does, in order, and stops at the first failure:
#   1. refuses while the service is active (stop it first: systemctl stop chess-arena);
#   2. runs PRAGMA integrity_check on the snapshot and checks it has tables;
#   3. copies it next to the live file, mode 0600, owner of the data directory, and checks the copy;
#   4. moves the live -wal and -shm files aside (a stale WAL beside a different database corrupts
#      it), hard-links the live database aside as <db>.pre-restore-<UTC time>, then renames the copy
#      over the live path (one atomic rename). Nothing is deleted: the old files stay for you.
# It does not start the service. Afterwards: `arena migrate` (the snapshot may predate the current
# schema), `arena audit verify --anchor <seq>:<hash>` against the last off-box head, then
# `systemctl start chess-arena`. Sponsor logos: see docs/portal/RUNBOOK.md "Restore drill".
#
# --dry-run   do steps 1-3 on the snapshot only; change nothing
# --yes       do not ask for the typed confirmation
# Env: DATABASE_PATH (default: read from the env file), ARENA_ENV_FILE (default /etc/chess-arena/env),
#      RESTORE_SERVICE (default chess-arena; the unit that must not be active).
# Needs: sqlite3. Run as root (or as the service user) so the ownership and the stop check hold.
set -euo pipefail

ENV_FILE="${ARENA_ENV_FILE:-/etc/chess-arena/env}"
SERVICE="${RESTORE_SERVICE:-chess-arena}"
dry=0
yes=0
snapshot=""
for arg in "$@"; do
  case "$arg" in
    --dry-run) dry=1 ;;
    --yes) yes=1 ;;
    -h | --help) sed -n '2,/^set -euo/p' "$0" | sed '$d' | sed 's/^# \{0,1\}//'; exit 0 ;;
    -*) echo "unknown option: $arg" >&2; exit 2 ;;
    *) [ -z "$snapshot" ] || { echo "one snapshot only" >&2; exit 2; }; snapshot="$arg" ;;
  esac
done
[ -n "$snapshot" ] || { echo "usage: restore.sh [--dry-run] [--yes] <snapshot.db>" >&2; exit 2; }
command -v sqlite3 >/dev/null || { echo "sqlite3 is not installed" >&2; exit 2; }

db="${DATABASE_PATH:-}"
if [ -z "$db" ] && [ -r "$ENV_FILE" ]; then
  db="$(sed -n 's/^DATABASE_PATH="\{0,1\}\([^"]*\)"\{0,1\}$/\1/p' "$ENV_FILE" | tail -n 1)"
fi
[ -n "$db" ] || { echo "DATABASE_PATH is not set and not in $ENV_FILE" >&2; exit 2; }

# 1. the service must be down
if command -v systemctl >/dev/null && systemctl is-active --quiet "$SERVICE"; then
  echo "refused: $SERVICE is active. Stop it first: systemctl stop $SERVICE" >&2
  exit 1
fi

# 2. the snapshot must be sound
[ -f "$snapshot" ] || { echo "refused: $snapshot is not a file" >&2; exit 1; }
if [ -e "$db" ] && [ "$snapshot" -ef "$db" ]; then
  echo "refused: the snapshot is the live database" >&2
  exit 1
fi
verdict="$(sqlite3 -readonly "$snapshot" 'PRAGMA integrity_check;' 2>&1 | head -n 3 || true)"
if [ "$verdict" != "ok" ]; then
  echo "refused: integrity_check on the snapshot said: $verdict" >&2
  exit 1
fi
tables="$(sqlite3 -readonly "$snapshot" 'SELECT count(*) FROM sqlite_schema;' 2>/dev/null || echo 0)"
if [ "$tables" -eq 0 ]; then
  echo "refused: the snapshot has no tables" >&2
  exit 1
fi
echo "snapshot ok: integrity_check ok, $tables schema objects"

dir="$(dirname "$db")"
stamp="$(date -u +%Y%m%dT%H%M%SZ)"
staged="$db.restore-$stamp"
aside="$db.pre-restore-$stamp"

if [ "$dry" = 1 ]; then
  echo "dry run: would copy the snapshot to $staged, move $db-wal and $db-shm aside, link $db to $aside, rename the copy over $db"
  exit 0
fi

if [ "$yes" != 1 ]; then
  printf 'Replace %s with %s? The old database is kept as %s. Type RESTORE: ' "$db" "$snapshot" "$aside"
  read -r answer
  [ "$answer" = RESTORE ] || { echo "cancelled"; exit 1; }
fi

# 3. stage the copy beside the live file (same filesystem, so the final rename is atomic)
mkdir -p "$dir"
cleanup() { rm -f -- "$staged"; }
trap cleanup EXIT
cp -- "$snapshot" "$staged"
chmod 0600 "$staged"
if [ "$(id -u)" = 0 ]; then
  owner="$(stat -c '%u:%g' "$dir" 2>/dev/null || stat -f '%u:%g' "$dir")"
  chown "$owner" "$staged"
fi
copy_verdict="$(sqlite3 -readonly "$staged" 'PRAGMA integrity_check;' 2>&1 | head -n 3 || true)"
[ "$copy_verdict" = "ok" ] || { echo "refused: the staged copy failed integrity_check: $copy_verdict" >&2; exit 1; }

# 4. swap
for suffix in -wal -shm; do
  if [ -e "$db$suffix" ]; then mv -- "$db$suffix" "$aside$suffix"; fi
done
if [ -e "$db" ]; then ln -- "$db" "$aside"; fi
mv -f -- "$staged" "$db"
trap - EXIT
echo "restored: $db now holds $snapshot"
[ ! -e "$aside" ] || echo "old database kept as $aside (delete it by hand when you are sure)"
echo "next: arena migrate; arena audit verify --anchor <seq>:<hash>; systemctl start $SERVICE"
