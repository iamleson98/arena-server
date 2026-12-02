#!/usr/bin/env bash
# Remove the capped TEST service from a shared node: stops it, deletes its unit, binary,
# configuration, data and user. Nothing else on the node is touched.
#
#   deploy/test-node/uninstall.sh --host ubuntu@54.38.79.214 --ssh-key ~/.ssh/lms-ovh --yes
set -euo pipefail
host="" key="" yes=0
while [ $# -gt 0 ]; do
  case "$1" in
    --host) host=$2; shift 2 ;;
    --ssh-key) key=$2; shift 2 ;;
    --yes) yes=1; shift ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done
[ -n "$host" ] && [ -n "$key" ] && [ "$yes" = 1 ] || {
  echo "usage: uninstall.sh --host user@host --ssh-key FILE --yes   (deletes /var/lib/arena-test)" >&2; exit 2; }
ssh -i "$key" -o BatchMode=yes "$host" "sudo bash -s" <<'EOF'
set -u
systemctl stop arena-test 2>/dev/null || true
# The firewall rules the test added (identified by their comment); nothing else is touched.
while n=$(iptables -S INPUT | grep -n -m1 -- '--comment arena-test' | cut -d: -f1) && [ -n "$n" ]; do
  iptables -D INPUT "$(( n - 1 ))" || break
done
systemctl disable arena-test 2>/dev/null || true
rm -f /etc/systemd/system/arena-test.service
systemctl daemon-reload
rm -rf /opt/arena-test /etc/arena-test /var/lib/arena-test
id arena-test >/dev/null 2>&1 && userdel arena-test
echo "arena-test removed"
EOF
