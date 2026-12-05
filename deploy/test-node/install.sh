#!/usr/bin/env bash
# Install (or update) the capped TEST service on a shared node. Run from your machine:
#
#   deploy/test-node/install.sh --host ubuntu@54.38.79.214 --ssh-key ~/.ssh/lms-ovh \
#       --binary release/arena --config-dir testnode
#
# --config-dir is the output of `arena-bot gen-config --out DIR --san <node ip>`. The script:
#   - creates the system user `arena-test` (no login, no home) and the directories
#     /opt/arena-test, /etc/arena-test (0750 root:arena-test), /var/lib/arena-test (0700);
#   - installs the binary, the generated configuration (paths rewritten, listen addresses set to
#     0.0.0.0:8443 and, for the plain-HTTP admin listener, 127.0.0.1:9090 or --admin-addr) and
#     the capped unit deploy/test-node/arena-test.service;
#   - --admin-addr 0.0.0.0:9090 lets a remote load generator reach /readyz, /metrics and the REST
#     API: only together with a firewall rule that admits the generator's address alone;
#   - does NOT start it, enable it at boot or touch the firewall, k3s or any other service.
# Remove everything with deploy/test-node/uninstall.sh.
set -euo pipefail

host="" key="" binary="" cfg="" admin="127.0.0.1:9090"
while [ $# -gt 0 ]; do
  case "$1" in
    --host) host=$2; shift 2 ;;
    --admin-addr) admin=$2; shift 2 ;;
    --ssh-key) key=$2; shift 2 ;;
    --binary) binary=$2; shift 2 ;;
    --config-dir) cfg=$2; shift 2 ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done
[ -n "$host" ] && [ -n "$key" ] && [ -f "$binary" ] && [ -d "$cfg" ] || {
  echo "usage: install.sh --host user@host --ssh-key FILE --binary arena --config-dir DIR" >&2; exit 2; }

here=$(cd "$(dirname "$0")" && pwd)
ssh_opts=(-i "$key" -o BatchMode=yes -o ConnectTimeout=15)
stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT

# The configuration with the node's paths: every path in the generated file points into $cfg.
sed -e "s#$(cd "$cfg" && pwd)/data#/var/lib/arena-test#g" \
    -e "s#$(cd "$cfg" && pwd)#/etc/arena-test#g" \
    -e 's#^ws_addr = .*#ws_addr = "0.0.0.0:8443"#' \
    -e "s#^admin_addr = .*#admin_addr = \"$admin\"#" \
    "$cfg/arena.toml" > "$stage/arena.toml"
if grep -q "$cfg" "$stage/arena.toml"; then echo "a local path is left in the config" >&2; exit 1; fi

mkdir -p "$stage/files"
cp "$binary" "$stage/files/arena"
cp "$stage/arena.toml" "$stage/files/arena.toml"
cp "$cfg/resume.key" "$cfg/api.key" "$stage/files/"
cp "$cfg/tls/cert.pem" "$cfg/tls/key.pem" "$stage/files/"
cp "$here/arena-test.service" "$stage/files/"

remote=/tmp/arena-test-stage.$$
ssh "${ssh_opts[@]}" "$host" "mkdir -m 700 $remote"
scp "${ssh_opts[@]}" -q -r "$stage"/files/* "$host:$remote/"
ssh "${ssh_opts[@]}" "$host" "sudo bash -s" <<EOF
set -euo pipefail
id arena-test >/dev/null 2>&1 || useradd --system --no-create-home --shell /usr/sbin/nologin arena-test
install -d -m 0755 -o root -g root /opt/arena-test
install -d -m 0750 -o root -g arena-test /etc/arena-test /etc/arena-test/tls
install -m 0755 -o root -g root $remote/arena /opt/arena-test/arena
install -m 0640 -o root -g arena-test $remote/arena.toml /etc/arena-test/arena.toml
install -m 0640 -o root -g arena-test $remote/resume.key /etc/arena-test/resume.key
install -m 0640 -o root -g arena-test $remote/api.key /etc/arena-test/api.key
install -m 0640 -o root -g arena-test $remote/cert.pem /etc/arena-test/tls/cert.pem
install -m 0640 -o root -g arena-test $remote/key.pem /etc/arena-test/tls/key.pem
install -m 0644 -o root -g root $remote/arena-test.service /etc/systemd/system/arena-test.service
rm -rf $remote
systemctl daemon-reload
systemd-analyze verify /etc/systemd/system/arena-test.service || true
/opt/arena-test/arena --version >/dev/null 2>&1 || true
echo "installed: not started, not enabled"
EOF
