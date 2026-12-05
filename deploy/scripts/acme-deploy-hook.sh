#!/bin/sh
# certbot deploy hook: installs a renewed certificate for the arena server and tells it to
# re-read it. Install as /etc/letsencrypt/renewal-hooks/deploy/arena.sh (certbot runs it only
# after a successful renewal and sets RENEWED_LINEAGE), or pass the lineage as $1:
#   /opt/arena/deploy/scripts/acme-deploy-hook.sh /etc/letsencrypt/live/play.example.org
# Issue the certificate with the DNS-01 challenge (docs/RUNBOOK.md section 1): the firewall keeps
# port 80 closed. The files land in /etc/arena/tls as 0640 root:arena, each written to a
# temporary name and renamed, and `systemctl reload arena` (SIGHUP) validates both files
# together: a bad pair is refused and the old certificate keeps serving.
set -eu

lineage=${1:-${RENEWED_LINEAGE:?set RENEWED_LINEAGE or pass the lineage directory}}
dest=${ARENA_TLS_DIR:-/etc/arena/tls}

for name in fullchain.pem privkey.pem; do
  install -m 0640 -o root -g arena "$lineage/$name" "$dest/$name.new"
done
mv "$dest/fullchain.pem.new" "$dest/fullchain.pem"
mv "$dest/privkey.pem.new" "$dest/privkey.pem"
systemctl reload arena
