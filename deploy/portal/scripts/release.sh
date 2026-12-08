#!/usr/bin/env bash
# release.sh - release the portal to the server. Run by the owner, by hand, from the repository.
#
#   DEPLOY_HOST=admin@arena.example.org ./deploy/portal/scripts/release.sh --dry-run   # the checks only
#   DEPLOY_HOST=admin@arena.example.org ./deploy/portal/scripts/release.sh              # asks before it ships
#
# CHANGES PRODUCTION. What it does, in order:
#   1. refuses a dirty tree, a submodule off its pinned commit, and any ref that is not the tip of
#      origin/main or exactly a v* tag;
#   2. builds in a CLEAN CLONE of that commit (not your working tree): bun install --frozen-lockfile,
#      format:check, lint, check, test, build, and test:e2e (unless --skip-e2e);
#   3. packs build/, drizzle/, the scripts and server sources the CLI and ops jobs import, package.json
#      and bun.lock; copies the archive to the server and verifies its sha256 there;
#   4. on the server: unpacks into /srv/chess-arena/releases/<id>, installs the locked PRODUCTION
#      dependencies as the service user, loads the native modules once, takes a pre-migration
#      snapshot, and runs `node scripts/migrate.ts` BEFORE the switch;
#   5. switches the `current` symlink atomically, restarts chess-arena, and waits up to
#      HEALTH_TIMEOUT seconds for /healthz and /api/season/status to answer on the loopback port;
#   6. if they do not: puts the symlink back, restarts, and says so (exit 1);
#   7. keeps the 5 newest releases (the current and previous one are never removed).
#
# MIGRATIONS ARE FORWARD-ONLY. A rollback swaps the code, not the schema. So every migration must
# keep the PREVIOUS release working (expand/contract): release N adds a column or table (expand);
# only release N+1, after N is proven, drops or renames what N no longer reads (contract). A
# release that cannot follow this rule needs a maintenance window and the pre-migration snapshot
# (printed below) as its rollback: `systemctl stop chess-arena`, restore.sh, previous symlink, start.
#
# Env:
#   DEPLOY_HOST (required)   ssh target with sudo, for example admin@arena.example.org
#   HEALTH_TIMEOUT           seconds, default 60
#   KEEP_RELEASES            default 5
#   CLOUDFLARE_API_TOKEN, CLOUDFLARE_ZONE_ID   optional, with --purge-edge: purge the whole edge cache
#                            after a healthy release (the token needs only Zone > Cache Purge)
# Options: --dry-run, --yes, --skip-e2e, --purge-edge
# Needs locally: git, bun, node, ssh, scp, tar, sha256sum or shasum, curl (for --purge-edge).
set -euo pipefail

dry=0 yes=0 skip_e2e=0 purge=0
for arg in "$@"; do
  case "$arg" in
    --dry-run) dry=1 ;;
    --yes) yes=1 ;;
    --skip-e2e) skip_e2e=1 ;;
    --purge-edge) purge=1 ;;
    -h | --help) sed -n '2,/^set -euo/p' "$0" | sed '$d' | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "unknown option: $arg" >&2; exit 2 ;;
  esac
done

: "${DEPLOY_HOST:?set DEPLOY_HOST, for example admin@arena.example.org}"
HEALTH_TIMEOUT="${HEALTH_TIMEOUT:-60}"
KEEP_RELEASES="${KEEP_RELEASES:-5}"
case "$KEEP_RELEASES" in '' | *[!0-9]*) echo "KEEP_RELEASES must be a number" >&2; exit 2 ;; esac
[ "$KEEP_RELEASES" -ge 2 ] || { echo "KEEP_RELEASES must be at least 2 (current and previous)" >&2; exit 2; }
SSH=(ssh -o BatchMode=yes -o ConnectTimeout=15)
SCP=(scp -o BatchMode=yes -o ConnectTimeout=15)

ROOT="$(git rev-parse --show-toplevel)" || { echo "run it from inside the repository" >&2; exit 1; }
cd "$ROOT"
fail() { echo "refused: $*" >&2; exit 1; }
sha256() { if command -v sha256sum >/dev/null; then sha256sum "$1" | awk '{print $1}'; else shasum -a 256 "$1" | awk '{print $1}'; fi; }

# 1. what may be released
[ -z "$(git status --porcelain --ignore-submodules=none)" ] || fail "the working tree is not clean (commit or stash)"
if git submodule status --recursive | grep -q '^[-+U]'; then
  fail "a submodule is not at its pinned commit (git submodule update --init --recursive)"
fi
head="$(git rev-parse HEAD)"
branch="$(git symbolic-ref --quiet --short HEAD || true)"
if tag="$(git describe --exact-match --tags --match 'v*' HEAD 2>/dev/null)"; then
  ref="tag $tag"
elif [ "$branch" = main ]; then
  git fetch --quiet origin main
  [ "$head" = "$(git rev-parse origin/main)" ] || fail "HEAD is not the tip of origin/main (pull or push first)"
  ref="main"
else
  fail "HEAD is neither the tip of main nor a v* tag (on '${branch:-a detached commit}')"
fi
id="$(date -u +%Y%m%dT%H%M%SZ)-$(git rev-parse --short=8 HEAD)"
echo "release $id from $ref ($head) to $DEPLOY_HOST"
if [ "$dry" = 1 ]; then
  "${SSH[@]}" "$DEPLOY_HOST" 'test -d /srv/chess-arena/releases && readlink -f /srv/chess-arena/current' ||
    echo "note: the server did not answer or has no release yet"
  echo "dry run: the checks above passed; nothing was built or changed"
  exit 0
fi
if [ "$yes" != 1 ]; then
  printf 'Ship %s to PRODUCTION (%s)? Type RELEASE: ' "$id" "$DEPLOY_HOST"
  read -r answer
  [ "$answer" = RELEASE ] || { echo "cancelled"; exit 1; }
fi

# 2. build in a clean clone
work="$(mktemp -d)"
trap 'rm -rf -- "${work:?}"' EXIT
git clone --quiet --no-hardlinks "$ROOT" "$work/src"
git -C "$work/src" checkout --quiet --detach "$head"
git -C "$work/src" submodule update --init --recursive --quiet
cd "$work/src/web"
bun install --frozen-lockfile
bun run format:check
bun run lint
bun run check
bun run test
bun run build
if [ "$skip_e2e" = 1 ]; then echo "e2e skipped (--skip-e2e): CI must be green for $head"; else bun run test:e2e; fi

# 3. pack
stage="$work/pack"
mkdir -p "$stage"
cp -R build drizzle scripts package.json bun.lock "$stage/"
mkdir -p "$stage/src/lib"
cp -R src/lib/server "$stage/src/lib/server"
find "$stage/src" -name '*.test.ts' -delete
printf '{"id":"%s","commit":"%s","ref":"%s"}\n' "$id" "$head" "$ref" >"$stage/release.json"
archive="$work/$id.tgz"
COPYFILE_DISABLE=1 tar -czf "$archive" -C "$stage" .
sum="$(sha256 "$archive")"
echo "archive $(du -h "$archive" | awk '{print $1}'), sha256 $sum"

# 4-7. ship and switch
"${SCP[@]}" "$archive" "$DEPLOY_HOST:/tmp/$id.tgz"
set +e
"${SSH[@]}" "$DEPLOY_HOST" sudo bash -s -- "$id" "$sum" "$HEALTH_TIMEOUT" "$KEEP_RELEASES" <<'REMOTE'
set -euo pipefail
id="$1" sum="$2" timeout="$3" keep="$4"
root=/srv/chess-arena
env_file=/etc/chess-arena/env
svc_user=chess-arena
rel="$root/releases/$id"
archive="/tmp/$id.tgz"

as_service() { runuser -u "$svc_user" -- env HOME=/var/lib/chess-arena BUN_INSTALL_CACHE_DIR=/var/lib/chess-arena/.bun-cache "$@"; }
in_release() { # run a command as the service user with the env file loaded, inside the release dir
  runuser -u "$svc_user" -- bash -c 'set -a; . "$1"; set +a; cd "$2"; shift 2; exec "$@"' _ "$env_file" "$rel" "$@"
}
port="$(sed -n 's/^PORT="\{0,1\}\([0-9]*\)"\{0,1\}$/\1/p' "$env_file" | tail -n 1)"
port="${port:-3000}"
healthy() {
  local deadline=$((SECONDS + timeout))
  while [ "$SECONDS" -lt "$deadline" ]; do
    if curl -fsS --max-time 3 "http://127.0.0.1:$port/healthz" 2>/dev/null | grep -q '"status":"ok"' &&
      curl -fsS --max-time 3 -o /dev/null "http://127.0.0.1:$port/api/season/status" 2>/dev/null; then
      return 0
    fi
    sleep 2
  done
  return 1
}
switch_to() { ln -sfn "$1" "$root/current.new" && mv -T "$root/current.new" "$root/current"; }

printf '%s  %s\n' "$sum" "$archive" | sha256sum -c - >/dev/null || { echo "checksum mismatch on the server"; exit 1; }
[ ! -e "$rel" ] || { echo "$rel exists already"; exit 1; }
previous=""
[ -L "$root/current" ] && previous="$(readlink -f "$root/current")"

mkdir "$rel"
tar -xzf "$archive" -C "$rel" --no-same-owner
rm -f "$archive"
chown -R "$svc_user:$svc_user" "$rel"
( cd "$rel" && as_service bun install --frozen-lockfile --production )
in_release node --input-type=module -e "
  const Database = (await import('better-sqlite3')).default;
  new Database(':memory:').close();
  await import('sharp');
  console.log('native modules load');
"
chown -R root:root "$rel"
chmod -R go-w "$rel"

db="$(sed -n 's/^DATABASE_PATH="\{0,1\}\([^"]*\)"\{0,1\}$/\1/p' "$env_file" | tail -n 1)"
if [ -n "$db" ] && [ -f "$db" ]; then
  in_release node scripts/ops/backup.ts
  echo "pre-migration snapshot taken (newest arena-*.db in the backup directory)"
fi
migrations_before=0
[ -n "$previous" ] && [ -d "$previous/drizzle" ] && migrations_before="$(find "$previous/drizzle" -maxdepth 1 -name '*.sql' | wc -l)"
migrations_after="$(find "$rel/drizzle" -maxdepth 1 -name '*.sql' | wc -l)"
in_release node scripts/migrate.ts
echo "migrations: $migrations_before before, $migrations_after after (forward-only)"

switch_to "$rel"
systemctl restart chess-arena
if healthy; then
  echo "healthy: $id is live"
else
  echo "UNHEALTHY after $timeout s: rolling back" >&2
  journalctl -u chess-arena -n 25 --no-pager >&2 || true
  if [ -n "$previous" ]; then
    switch_to "$previous"
    systemctl restart chess-arena
    if healthy; then echo "rolled back: $previous is live again" >&2; else echo "ROLLBACK ALSO UNHEALTHY: look at the server now" >&2; fi
    if [ "$migrations_after" -gt "$migrations_before" ]; then
      echo "WARNING: this release added migrations that ran. The previous code runs on the NEW schema; if it misbehaves, stop the service and restore the pre-migration snapshot with restore.sh." >&2
    fi
  else
    echo "no previous release to return to; the service is left as it is" >&2
  fi
  exit 1
fi

# keep the newest $keep releases; never the current or the previous one
current_dir="$(readlink -f "$root/current")"
n=0
for dir in $(find "$root/releases" -mindepth 1 -maxdepth 1 -type d -name '[0-9]*T[0-9]*Z-*' | sort -r); do
  n=$((n + 1))
  [ "$n" -gt "$keep" ] || continue
  [ "$dir" != "$current_dir" ] && [ "$dir" != "$previous" ] || continue
  : "${dir:?}"
  rm -rf -- "$dir"
  echo "removed old release $dir"
done
REMOTE
status=$?
set -e
"${SSH[@]}" "$DEPLOY_HOST" "rm -f /tmp/$id.tgz" || true
[ "$status" = 0 ] || { echo "RELEASE FAILED (exit $status); the server is on its previous release unless the output above says otherwise" >&2; exit 1; }

if [ "$purge" = 1 ]; then
  : "${CLOUDFLARE_API_TOKEN:?--purge-edge needs CLOUDFLARE_API_TOKEN}"
  : "${CLOUDFLARE_ZONE_ID:?--purge-edge needs CLOUDFLARE_ZONE_ID}"
  printf 'header = "Authorization: Bearer %s"\n' "$CLOUDFLARE_API_TOKEN" |
    curl -fsS -K - -X POST -H 'Content-Type: application/json' --data '{"purge_everything":true}' \
      "https://api.cloudflare.com/client/v4/zones/$CLOUDFLARE_ZONE_ID/purge_cache" >/dev/null
  echo "edge cache purged"
fi
echo "done: $id"
