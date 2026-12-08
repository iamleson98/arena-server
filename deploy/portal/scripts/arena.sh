#!/usr/bin/env bash
# arena - operator commands for the Chess Arena server. Installed as /usr/local/bin/arena by
# install-server.sh. It always runs the work as the service user (the portal CLI refuses root and
# refuses a user that does not own the database) with the production env file loaded.
#
#   arena status                         service, /healthz, /api/season/status, timers
#   arena portal admin enrol <id>        the portal CLI (admin enrol | reset | status)
#   arena audit verify [--anchor SEQ:HASH]   walk the audit hash chain (same code as the admin page)
#   arena audit head                     export the chain head now (file, plus RCLONE_REMOTE if set)
#   arena backup                         one snapshot now (hourly timer does it too)
#   arena gc                             media GC and oauth_state purge now
#   arena migrate                        apply pending migrations of the CURRENT release (release.sh
#                                        does this before the switch; this is for a restore)
#
# Env: ARENA_ENV_FILE (default /etc/chess-arena/env), ARENA_ROOT (default /srv/chess-arena),
#      ARENA_USER (default chess-arena).
set -euo pipefail

ENV_FILE="${ARENA_ENV_FILE:-/etc/chess-arena/env}"
ROOT="${ARENA_ROOT:-/srv/chess-arena}"
SERVICE_USER="${ARENA_USER:-chess-arena}"

usage() { sed -n '2,/^set -euo/p' "$0" | sed '$d' | sed 's/^# \{0,1\}//' >&2; exit 2; }

# Second stage: already the service user, so load the env file and run.
if [ "${1:-}" = --as-service ]; then
  shift
  set -a
  # shellcheck disable=SC1090
  . "$ENV_FILE"
  set +a
  cd "$ROOT/current"
  cmd="${1:-}"
  [ -n "$cmd" ] || usage
  shift
  case "$cmd" in
    portal) exec node scripts/portal.ts "$@" ;;
    audit)
      case "${1:-}" in
        verify) shift; exec node scripts/ops/audit-verify.ts "$@" ;;
        head) exec node scripts/ops/audit-head.ts ;;
        *) usage ;;
      esac ;;
    backup) exec node scripts/ops/backup.ts ;;
    gc) exec /usr/local/bin/bun scripts/ops/gc.ts ;;
    migrate) exec node scripts/migrate.ts ;;
    *) usage ;;
  esac
fi

cmd="${1:-}"
[ -n "$cmd" ] || usage

if [ "$cmd" = status ]; then
  port="$(sed -n 's/^PORT="\{0,1\}\([0-9]*\)"\{0,1\}$/\1/p' "$ENV_FILE" 2>/dev/null | tail -n 1)"
  port="${port:-3000}"
  systemctl is-active chess-arena || true
  readlink -f "$ROOT/current" || true
  curl -fsS --max-time 5 "http://127.0.0.1:$port/healthz" || echo "healthz: no answer"
  echo
  curl -fsS --max-time 5 "http://127.0.0.1:$port/api/season/status" || echo "season status: no answer"
  echo
  systemctl list-timers 'chess-arena-*' --no-pager || true
  exit 0
fi

case "$cmd" in portal | audit | backup | gc | migrate) ;; *) usage ;; esac

stage=(env "ARENA_ENV_FILE=$ENV_FILE" "ARENA_ROOT=$ROOT" "ARENA_USER=$SERVICE_USER" "$0" --as-service "$@")
if [ "$(id -un)" = "$SERVICE_USER" ]; then
  exec "${stage[@]}"
elif [ "$(id -u)" = 0 ]; then
  exec runuser -u "$SERVICE_USER" -- "${stage[@]}"
else
  exec sudo -u "$SERVICE_USER" "${stage[@]}"
fi
