#!/usr/bin/env bash
# install-server.sh - first install (and every re-run) on a fresh OVH Debian 12 / Ubuntu 24.04 VPS.
#
#   scp -r deploy <admin>@<server>:        # the whole deploy/ directory
#   ssh <admin>@<server> sudo ./deploy/portal/scripts/install-server.sh [options]
#
# It is idempotent: a second run changes nothing that is already right. It does NOT start the
# portal (there is no release yet: deploy/portal/scripts/release.sh does that), does NOT write secrets,
# and does NOT touch sshd. The tunnel credentials are yours to create (docs/portal/RUNBOOK.md).
#
# Options:
#   --enable-firewall    turn ufw on: deny inbound except SSH (outbound open: cloudflared dials out).
#                        Off by default because a wrong SSH port locks you out; the script prints the
#                        port it detected and asks you to confirm it unless --yes is given.
#   --with-rclone        install rclone (off-box backups to R2; optional)
#   --with-build-tools   install build-essential and python3 (only if `bun install` has to compile
#                        better-sqlite3 or sharp because no prebuilt binary matches)
#   --yes                do not ask for confirmations
#   --check              change nothing, only report the state (also: clock, firewall, SSH settings)
#
# Env: NODE_MAJOR (default 26), BUN_VERSION (default 1.4.3: keep it equal to CI), SERVICE_USER
#      (default chess-arena).
# Why bun on the server: the release ships no node_modules (better-sqlite3 and sharp are native and
# the build machine is not this machine); the server installs the locked production dependencies
# itself with `bun install --frozen-lockfile --production`, and scripts/ops/gc.ts needs bun until
# the sponsor media module loads under Node's type stripping.
set -euo pipefail

NODE_MAJOR="${NODE_MAJOR:-26}"
BUN_VERSION="${BUN_VERSION:-1.4.3}"
SERVICE_USER="${SERVICE_USER:-chess-arena}"
APP_ROOT=/srv/chess-arena
DATA_DIR=/var/lib/chess-arena
BACKUP_DIR=/var/backups/chess-arena
CONF_DIR=/etc/chess-arena

firewall=0 rclone=0 build_tools=0 yes=0 check_only=0
for arg in "$@"; do
  case "$arg" in
    --enable-firewall) firewall=1 ;;
    --with-rclone) rclone=1 ;;
    --with-build-tools) build_tools=1 ;;
    --yes) yes=1 ;;
    --check) check_only=1 ;;
    -h | --help) sed -n '2,/^set -euo/p' "$0" | sed '$d' | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "unknown option: $arg" >&2; exit 2 ;;
  esac
done

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
deploy="$(dirname "$here")"
problems=0
say() { printf '==> %s\n' "$*"; }
bad() { printf '!!  %s\n' "$*" >&2; problems=$((problems + 1)); }
need_root() { [ "$(id -u)" = 0 ] || { echo "run as root (sudo)" >&2; exit 2; }; }

check() {
  say "checks"
  if command -v chronyc >/dev/null; then
    local tracking
    tracking="$(chronyc tracking 2>&1 || true)"
    if printf '%s' "$tracking" | grep -q "Leap status *: Normal"; then
      printf '   clock: synchronised, %s\n' "$(printf '%s\n' "$tracking" | sed -n 's/^System time *: *//p')"
    else
      bad "chrony is not synchronised (chronyc tracking): season deadlines are wall-clock"
    fi
    if grep -Rqs '^[[:space:]]*makestep' /etc/chrony/chrony.conf /etc/chrony/conf.d /etc/chrony/sources.d 2>/dev/null; then
      bad "chrony still has a makestep directive: the clock may jump instead of slewing"
    fi
  else
    bad "chrony is not installed"
  fi
  if command -v ufw >/dev/null && ufw status 2>/dev/null | grep -q "Status: active"; then
    printf '   firewall: ufw active\n'
  else
    bad "ufw is not active (re-run with --enable-firewall once you know the SSH port)"
  fi
  if command -v sshd >/dev/null; then
    local effective
    effective="$(sshd -T 2>/dev/null || true)"
    printf '%s\n' "$effective" | grep -qi '^passwordauthentication no' || bad "sshd allows password logins (set PasswordAuthentication no)"
    printf '%s\n' "$effective" | grep -qi '^permitrootlogin \(no\|prohibit-password\)' || bad "sshd allows root password login (set PermitRootLogin no)"
  fi
  if command -v node >/dev/null; then
    printf '   node: %s\n' "$(node -v)"
  else
    bad "node is not installed"
  fi
  if command -v bun >/dev/null; then printf '   bun: %s\n' "$(bun --version)"; else bad "bun is not installed"; fi
  if command -v cloudflared >/dev/null; then
    printf '   cloudflared: %s\n' "$(cloudflared --version | head -n 1)"
  else
    bad "cloudflared is not installed"
  fi
  command -v sqlite3 >/dev/null || bad "sqlite3 CLI is not installed"
  id "$SERVICE_USER" >/dev/null 2>&1 || bad "user $SERVICE_USER does not exist"
  [ -f "$CONF_DIR/env" ] && [ "$(stat -c '%a' "$CONF_DIR/env")" = 640 ] || bad "$CONF_DIR/env is missing or not mode 0640"
  local exposed
  exposed="$(ss -H -tln 2>/dev/null | awk '{print $4}' | grep -Ev '^(127\.|\[::1\]|::1)' | grep -Ev ':22$' || true)"
  [ -z "$exposed" ] || bad "something listens on a non-loopback address besides SSH: $(printf '%s' "$exposed" | tr '\n' ' ')"
  if [ "$problems" -gt 0 ]; then echo "$problems problem(s)" >&2; return 1; fi
  echo "all checks passed"
}

if [ "$check_only" = 1 ]; then check; exit $?; fi
need_root
command -v apt-get >/dev/null || { echo "this installer is for Debian/Ubuntu (apt)" >&2; exit 2; }
export DEBIAN_FRONTEND=noninteractive

say "base packages"
packages=(ca-certificates curl gnupg unzip sqlite3 chrony unattended-upgrades fail2ban ufw)
[ "$rclone" = 1 ] && packages+=(rclone)
[ "$build_tools" = 1 ] && packages+=(build-essential python3)
apt-get update -qq
apt-get install -y -qq --no-install-recommends "${packages[@]}"

say "timezone UTC"
timedatectl set-timezone UTC

say "node $NODE_MAJOR (NodeSource apt repository)"
if ! command -v node >/dev/null || [ "$(node -p 'process.versions.node.split(".")[0]')" -lt "$NODE_MAJOR" ]; then
  install -d -m 0755 /etc/apt/keyrings
  curl -fsSL https://deb.nodesource.com/gpgkey/nodesource-repo.gpg.key | gpg --dearmor --yes -o /etc/apt/keyrings/nodesource.gpg
  echo "deb [signed-by=/etc/apt/keyrings/nodesource.gpg] https://deb.nodesource.com/node_${NODE_MAJOR}.x nodistro main" >/etc/apt/sources.list.d/nodesource.list
  apt-get update -qq
  apt-get install -y -qq nodejs
fi

say "bun $BUN_VERSION (GitHub release, checksum verified)"
if [ "$(bun --version 2>/dev/null || true)" != "$BUN_VERSION" ]; then
  case "$(uname -m)" in
    x86_64) asset=bun-linux-x64 ;;
    aarch64) asset=bun-linux-aarch64 ;;
    *) echo "unsupported architecture $(uname -m)" >&2; exit 2 ;;
  esac
  base="https://github.com/oven-sh/bun/releases/download/bun-v${BUN_VERSION}"
  work="$(mktemp -d)"
  trap 'rm -rf -- "${work:?}"' EXIT
  curl -fsSL -o "$work/$asset.zip" "$base/$asset.zip"
  curl -fsSL -o "$work/SHASUMS256.txt" "$base/SHASUMS256.txt"
  (cd "$work" && grep " $asset.zip\$" SHASUMS256.txt | sha256sum -c -)
  unzip -q -o "$work/$asset.zip" -d "$work"
  install -m 0755 "$work/$asset/bun" /usr/local/bin/bun
fi

say "cloudflared (Cloudflare apt repository)"
if ! command -v cloudflared >/dev/null; then
  install -d -m 0755 /usr/share/keyrings
  curl -fsSL https://pkg.cloudflare.com/cloudflare-main.gpg -o /usr/share/keyrings/cloudflare-main.gpg
  echo "deb [signed-by=/usr/share/keyrings/cloudflare-main.gpg] https://pkg.cloudflare.com/cloudflared any main" >/etc/apt/sources.list.d/cloudflared.list
  apt-get update -qq
  apt-get install -y -qq cloudflared
fi

say "service user and directories"
if ! id "$SERVICE_USER" >/dev/null 2>&1; then
  useradd --system --user-group --home-dir "$DATA_DIR" --no-create-home --shell /usr/sbin/nologin "$SERVICE_USER"
fi
install -d -m 0755 -o root -g root "$APP_ROOT" "$APP_ROOT/releases"
install -d -m 0700 -o "$SERVICE_USER" -g "$SERVICE_USER" "$DATA_DIR" "$BACKUP_DIR"
install -d -m 0750 -o root -g "$SERVICE_USER" "$CONF_DIR"
if [ ! -e "$CONF_DIR/env" ]; then
  install -m 0640 -o root -g "$SERVICE_USER" "$deploy/portal/env.production.example" "$CONF_DIR/env"
  echo "   wrote the TEMPLATE $CONF_DIR/env: edit it before the first release (docs/portal/RUNBOOK.md)"
fi
chmod 0640 "$CONF_DIR/env"

say "systemd units and the arena command"
for unit in chess-arena.service chess-arena-backup.service chess-arena-backup.timer \
  chess-arena-gc.service chess-arena-gc.timer chess-arena-audit-head.service chess-arena-audit-head.timer; do
  install -m 0644 "$deploy/portal/systemd/$unit" "/etc/systemd/system/$unit"
done
install -m 0755 "$here/arena.sh" /usr/local/bin/arena
install -m 0755 "$here/restore.sh" /usr/local/sbin/chess-arena-restore
systemctl daemon-reload
systemctl enable chess-arena.service chess-arena-backup.timer chess-arena-gc.timer chess-arena-audit-head.timer >/dev/null
systemctl start chess-arena-backup.timer chess-arena-gc.timer chess-arena-audit-head.timer

say "chrony: slew only, never step (season deadlines are wall-clock compared by the tick)"
# Debian and Ubuntu ship `makestep 1 3` (step the clock in the first updates); without it chrony
# only slews. The old file is kept as chrony.conf.orig-chess-arena.
conf=/etc/chrony/chrony.conf
if grep -Eq '^[[:space:]]*makestep' "$conf"; then
  [ -e "$conf.orig-chess-arena" ] || cp -p "$conf" "$conf.orig-chess-arena"
  sed -i -E 's/^([[:space:]]*makestep.*)$/# disabled by chess-arena (slew only): \1/' "$conf"
fi
systemctl enable chrony >/dev/null
systemctl restart chrony

say "unattended upgrades (security updates of the distribution; Node and cloudflared stay manual)"
cat >/etc/apt/apt.conf.d/20auto-upgrades <<'CONF'
APT::Periodic::Update-Package-Lists "1";
APT::Periodic::Unattended-Upgrade "1";
CONF

say "fail2ban (sshd jail)"
install -d -m 0755 /etc/fail2ban/jail.d
cat >/etc/fail2ban/jail.d/chess-arena-sshd.local <<'CONF'
[sshd]
enabled = true
backend = systemd
maxretry = 5
findtime = 10m
bantime = 1h
CONF
systemctl enable fail2ban >/dev/null
systemctl restart fail2ban

if [ "$firewall" = 1 ]; then
  say "firewall"
  ssh_port="$(sshd -T 2>/dev/null | awk '$1 == "port" {print $2; exit}')"
  ssh_port="${ssh_port:-22}"
  echo "   inbound allowed: tcp/$ssh_port (SSH) only; everything else inbound is denied"
  if [ "$yes" != 1 ]; then
    printf 'Enable ufw with SSH on port %s? Type YES: ' "$ssh_port"
    read -r answer
    [ "$answer" = YES ] || { echo "firewall left as it was"; firewall=0; }
  fi
  if [ "$firewall" = 1 ]; then
    ufw default deny incoming
    ufw default allow outgoing
    ufw allow "$ssh_port/tcp"
    ufw --force enable
  fi
fi

cat <<'NOTES'

SSH hardening is yours (this script never edits sshd): key-only login, no root login, a named
admin account with sudo. Put the settings in /etc/ssh/sshd_config.d/10-chess-arena.conf:
    PasswordAuthentication no
    PermitRootLogin no
    KbdInteractiveAuthentication no
then `sshd -t && systemctl reload ssh`, from a second open session. OVH also has an edge firewall
in its control panel: allow SSH from your own address there too, if you use it.

Next: docs/portal/RUNBOOK.md "First install" (env file, cloudflared tunnel, first release).
NOTES

check || true
