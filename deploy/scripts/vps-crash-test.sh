#!/bin/sh
# S4 against a REMOTE test node: play games over the network, kill the arena service from
# outside while they run, wait for systemd to restart it, then verify every game against the
# bot's ledger (docs/RUNBOOK.md section 11.5). The bot cannot start or stop a server it did not
# start, so this script does the stopping:
#
#   1. start `arena-bot run games --attach ... --defer-verify --ledger L` in the background,
#   2. after --crash-after-s: note the time, `ssh HOST systemctl kill -s SIGKILL arena`
#      (SIGTERM with --graceful),
#   3. wait until /readyz answers again, let the bot finish,
#   4. `arena-bot verify --ledger L --kill-at-ms T` with that time (checks a to h, the moves
#      acked more than the loss window before the kill must be archived, nothing may be lost).
#
# THIS KILLS A SERVICE. It refuses to run unless you pass --yes-this-is-a-test-node, which says
# that nobody is playing on the node and that losing the last milliseconds of its games is fine.
# Never point it at a node that serves customers.
#
# Both clocks are the bot host's: the kill time is read here just before the signal is sent, so
# the true kill is later than T (the ssh round trip). The verifier does not trust T as the
# death: it bounds the real death with the first burst of unexpected client socket closes the
# bot recorded at or after T, and applies the loss window before that moment (--graceful stays
# anchored at T; docs/RUNBOOK.md section 11.5).
set -eu

usage() {
  cat >&2 <<'USAGE'
usage: vps-crash-test.sh --yes-this-is-a-test-node --ssh USER@HOST --attach https://HOST[:PORT]
         --admin-url http://127.0.0.1:PORT --api-key-file FILE --ticket-key-file FILE --kid KID
         (--ca-cert FILE | --insecure-skip-verify)
         [--bot ./target/release/arena-bot] [--service arena] [--sudo] [--graceful]
         [--games 200] [--duration-s 240] [--crash-after-s 90] [--ready-timeout-s 120]
         [--out-dir DIR] [--bot-arg ARG]...

--admin-url is where the admin listener of the node answers from here, usually an ssh tunnel:
  ssh -N -L 19090:127.0.0.1:9090 USER@HOST &      then   --admin-url http://127.0.0.1:19090
--sudo prefixes the remote systemctl with `sudo -n`. --bot-arg passes one more flag to the bot's
`run` (repeat it; for example --bot-arg --max-plies --bot-arg 60).
USAGE
  exit 2
}

confirmed=no ssh_target='' attach='' admin_url='' api_key='' ticket_key='' kid=''
ca_cert='' insecure=no bot=./target/release/arena-bot service=arena sudo='' graceful=no
games=200 duration_s=240 crash_after_s=90 ready_timeout_s=120 out_dir=''
bot_args_file=$(mktemp)
trap 'rm -f "$bot_args_file"' EXIT

while [ $# -gt 0 ]; do
  case $1 in
    --yes-this-is-a-test-node) confirmed=yes; shift ;;
    --ssh) ssh_target=${2:?}; shift 2 ;;
    --attach) attach=${2:?}; shift 2 ;;
    --admin-url) admin_url=${2:?}; shift 2 ;;
    --api-key-file) api_key=${2:?}; shift 2 ;;
    --ticket-key-file) ticket_key=${2:?}; shift 2 ;;
    --kid) kid=${2:?}; shift 2 ;;
    --ca-cert) ca_cert=${2:?}; shift 2 ;;
    --insecure-skip-verify) insecure=yes; shift ;;
    --bot) bot=${2:?}; shift 2 ;;
    --service) service=${2:?}; shift 2 ;;
    --sudo) sudo='sudo -n'; shift ;;
    --graceful) graceful=yes; shift ;;
    --games) games=${2:?}; shift 2 ;;
    --duration-s) duration_s=${2:?}; shift 2 ;;
    --crash-after-s) crash_after_s=${2:?}; shift 2 ;;
    --ready-timeout-s) ready_timeout_s=${2:?}; shift 2 ;;
    --out-dir) out_dir=${2:?}; shift 2 ;;
    --bot-arg) printf '%s\n' "${2:?}" >> "$bot_args_file"; shift 2 ;;
    -h|--help) usage ;;
    *) echo "vps-crash-test.sh: unknown argument $1" >&2; usage ;;
  esac
done

if [ "$confirmed" != yes ]; then
  echo "vps-crash-test.sh: refusing to kill a service without --yes-this-is-a-test-node" >&2
  echo "  (this sends SIGKILL to the '$service' unit on the node: only for a node nobody plays on)" >&2
  exit 2
fi
for need in ssh_target attach admin_url api_key ticket_key kid; do
  eval "value=\$$need"
  [ -n "$value" ] || { echo "vps-crash-test.sh: missing --$(echo "$need" | tr _ -)" >&2; usage; }
done
if [ -n "$ca_cert" ] && [ "$insecure" = yes ]; then
  echo "vps-crash-test.sh: --ca-cert and --insecure-skip-verify exclude each other" >&2; exit 2
fi
if [ -z "$ca_cert" ] && [ "$insecure" = no ]; then
  echo "vps-crash-test.sh: give --ca-cert FILE or, for a self-signed test node, --insecure-skip-verify" >&2; exit 2
fi
case $service in *[!A-Za-z0-9_.@-]*|'') echo "vps-crash-test.sh: odd service name" >&2; exit 2 ;; esac
for number in games duration_s crash_after_s ready_timeout_s; do
  eval "value=\$$number"
  case $value in ''|*[!0-9]*) echo "vps-crash-test.sh: --$(echo "$number" | tr _ -) must be a number" >&2; exit 2 ;; esac
done
if [ "$duration_s" -le $((crash_after_s + 60)) ]; then
  echo "vps-crash-test.sh: --duration-s must be at least 60 s longer than --crash-after-s" >&2; exit 2
fi
[ -x "$bot" ] || { echo "vps-crash-test.sh: $bot is not executable (build with cargo build --release -p arena-bot)" >&2; exit 2; }
command -v curl >/dev/null || { echo "vps-crash-test.sh: curl is needed" >&2; exit 2; }

now_ms() {
  ms=$(date +%s%3N 2>/dev/null || true)
  case $ms in ''|*[!0-9]*) ms=$(perl -MTime::HiRes=time -e 'printf "%d\n", time * 1000') ;; esac
  printf '%s\n' "$ms"
}

[ -n "$out_dir" ] || out_dir=$(mktemp -d)
mkdir -p "$out_dir"
ledger=$out_dir/ledger.jsonl
run_report=$out_dir/run.json
verify_report=$out_dir/verify.json
echo "vps-crash-test.sh: output in $out_dir"

echo "vps-crash-test.sh: checking ssh and the admin listener"
ssh -o BatchMode=yes -o ConnectTimeout=10 "$ssh_target" true
curl -fsS --max-time 5 "$admin_url/readyz" >/dev/null || {
  echo "vps-crash-test.sh: $admin_url/readyz does not answer 200: is the ssh -L tunnel up and the server ready?" >&2
  exit 1
}

set -- "$bot" run games --attach "$attach" --admin-url "$admin_url" \
  --api-key-file "$api_key" --ticket-key-file "$ticket_key" --kid "$kid" \
  --games "$games" --duration-s "$duration_s" --drain-s 180 --reconnect-prob 0.002 \
  --defer-verify --ledger "$ledger" --report "$run_report"
if [ -n "$ca_cert" ]; then set -- "$@" --ca-cert "$ca_cert"; else set -- "$@" --insecure-skip-verify; fi
while IFS= read -r extra; do set -- "$@" "$extra"; done < "$bot_args_file"

"$@" > "$out_dir/bot.log" 2>&1 &
bot_pid=$!
trap 'rm -f "$bot_args_file"; kill "$bot_pid" 2>/dev/null || true' EXIT

echo "vps-crash-test.sh: bot running (pid $bot_pid), killing the service in ${crash_after_s}s"
sleep "$crash_after_s"
kill -0 "$bot_pid" 2>/dev/null || { echo "vps-crash-test.sh: the bot ended before the kill; see $out_dir/bot.log" >&2; exit 1; }

if [ "$graceful" = yes ]; then signal=SIGTERM; mark=graceful; else signal=SIGKILL; mark=''; fi
killed_at=$(now_ms)
# shellcheck disable=SC2086
ssh -o BatchMode=yes "$ssh_target" "$sudo systemctl kill -s $signal $service"
echo "vps-crash-test.sh: sent $signal to $service at $killed_at ms; waiting for /readyz"

begun=$(date +%s)
until curl -fsS --max-time 3 "$admin_url/readyz" >/dev/null 2>&1; do
  if [ $(( $(date +%s) - begun )) -gt "$ready_timeout_s" ]; then
    echo "vps-crash-test.sh: the server was not ready ${ready_timeout_s}s after the kill (is Restart=always set?)" >&2
    exit 1
  fi
  sleep 1
done
echo "vps-crash-test.sh: ready again $(( $(date +%s) - begun )) s after the kill (includes the restart delay); letting the bot finish"

bot_status=0
wait "$bot_pid" || bot_status=$?
trap 'rm -f "$bot_args_file"' EXIT
echo "vps-crash-test.sh: bot exit status $bot_status (0 = no scenario failure; games are checked next)"

kill_arg=$killed_at
[ -z "$mark" ] || kill_arg=$killed_at:$mark
verify_status=0
"$bot" verify --ledger "$ledger" --admin-url "$admin_url" --api-key-file "$api_key" \
  --kill-at-ms "$kill_arg" --report "$verify_report" || verify_status=$?
echo "vps-crash-test.sh: reports: $run_report $verify_report; bot log: $out_dir/bot.log"
if [ "$bot_status" -ne 0 ] || [ "$verify_status" -ne 0 ]; then
  echo "vps-crash-test.sh: FAIL (bot $bot_status, verify $verify_status)" >&2
  exit 1
fi
echo "vps-crash-test.sh: PASS"
