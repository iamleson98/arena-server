#!/bin/sh
# Starts the built portal on 127.0.0.1:4173 against a seeded demo database for the k6 scripts.
#   DATABASE_PATH=./data/load.db ADMIN_SECRET_KEY=... bun run seed:demo   (once)
#   bun run build && sh scripts/load/run-server.sh
set -eu
cd "$(dirname "$0")/../.."
export HOST=127.0.0.1 PORT="${PORT:-4173}"
export ORIGIN="http://127.0.0.1:${PORT}"
export DATABASE_PATH="${DATABASE_PATH:-./data/load.db}"
export AUTH_INSECURE_DEV_COOKIES=true ADMIN_USER_IDS=1 ADDRESS_HEADER=CF-Connecting-IP
export ADMIN_SECRET_KEY="${ADMIN_SECRET_KEY:-ZGVtby1hZG1pbi1zZWNyZXQta2V5LTMyLWJ5dGVzISE=}"
export MAIL_OUTBOX_DIR=./data/load-outbox
export LOOP_MONITOR_FILE="${LOOP_MONITOR_FILE:-./data/load-loop.log}"
exec "${NODE:-node}" --import ./scripts/load/loop-monitor.mjs build > "${SERVER_LOG:-/dev/null}"
