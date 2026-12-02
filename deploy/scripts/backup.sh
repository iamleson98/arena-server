#!/bin/sh
# Copies the newest arena backup off the box. The server writes the backups itself (the
# [backup] section of arena.toml: a consistent online copy every interval, the newest `keep`
# stay); this script only checks the newest one and ships it. Run it from cron, for example
#   17 * * * *  arena  ARENA_BACKUP_REMOTE=offsite:arena-backups /opt/arena/deploy/scripts/backup.sh
# It needs rclone with a remote configured for the arena user; sqlite3 is used for an
# integrity check when it is installed. Exit status is non-zero when the newest backup is
# missing, stale, not a SQLite file or damaged, so cron mail or a monitor notices.
set -eu

dir=${ARENA_BACKUP_DIR:-/var/lib/arena/backups}
remote=${ARENA_BACKUP_REMOTE:?set ARENA_BACKUP_REMOTE, for example offsite:arena-backups}
max_age_s=${ARENA_BACKUP_MAX_AGE_S:-7200}

newest=$(find "$dir" -maxdepth 1 -name 'arena-*.db' | sort | tail -n 1)
if [ -z "$newest" ]; then
  echo "backup.sh: no backup in $dir" >&2
  exit 1
fi

now=$(date +%s)
modified=$(stat -c %Y "$newest" 2>/dev/null || stat -f %m "$newest")
if [ $((now - modified)) -gt "$max_age_s" ]; then
  echo "backup.sh: newest backup $newest is older than ${max_age_s}s: is the server running?" >&2
  exit 1
fi

if [ "$(head -c 15 "$newest")" != "SQLite format 3" ]; then
  echo "backup.sh: $newest is not a SQLite database" >&2
  exit 1
fi

if command -v sqlite3 >/dev/null 2>&1; then
  result=$(sqlite3 "file:$newest?mode=ro" 'PRAGMA quick_check;')
  if [ "$result" != "ok" ]; then
    echo "backup.sh: quick_check of $newest failed: $result" >&2
    exit 1
  fi
fi

rclone copyto "$newest" "$remote/$(basename "$newest")"
echo "backup.sh: copied $(basename "$newest") to $remote"
