# Rerun spike ws-mem on the real VPS (Linux)

The macOS numbers in `docs/CAPACITY.md` are indicative only (user-space memory and relative CPU).
Kernel socket memory, softirq cost, throughput and the 100k claim can only be measured on Linux,
with the load coming from other source IPs. Reference box: 6 vCPU, 12 GB RAM, Linux (ARCHITECTURE
section 1). Run as a normal user with `sudo` for the sysctls; undo them with a reboot.

## 1. Build (server box and every load host)

```bash
cd arena-server
cargo build --release -p arena-spike-ws-mem          # target/release/{server,loadgen}
```

## 2. Server box: limits and sysctls

```bash
ulimit -n 1048576                                     # same shell that starts the server
sudo sysctl -w fs.file-max=2000000 fs.nr_open=1048576
sudo sysctl -w net.core.somaxconn=8192 net.ipv4.tcp_max_syn_backlog=8192 net.core.netdev_max_backlog=16384
sudo sysctl -w net.ipv4.tcp_rmem="4096 16384 1048576" net.ipv4.tcp_wmem="4096 16384 1048576"
sudo sysctl -w net.ipv4.tcp_notsent_lowat=16384       # ARCHITECTURE section 3 (global here)
sudo sysctl -w net.ipv4.tcp_mem="786432 1048576 1572864"   # pages; not the binding limit at 100k
# conntrack would count every socket: either unload it or NOTRACK the ports
sudo iptables -t raw -A PREROUTING -p tcp --dport 9443:9450 -j NOTRACK   # or: sudo modprobe -r nf_conntrack
```

## 3. Load hosts: ports and source IPs

One (source IP, server IP, server port) tuple offers about 28k-64k ephemeral ports. The server
listens on `--ports 8` consecutive ports and `loadgen` rotates over them, so 8 ports times 3 source
IPs reaches 100k+ connections per load host. Use at least two load hosts, each with several IPs.

```bash
ulimit -n 1048576
sudo sysctl -w net.ipv4.ip_local_port_range="1024 65535" net.ipv4.tcp_tw_reuse=1
# extra source addresses on the NIC (pick free addresses of the subnet), or on loopback for a
# single-box run: any 127.0.0.x works without configuration on Linux
sudo ip addr add 10.0.0.101/24 dev eth0 && sudo ip addr add 10.0.0.102/24 dev eth0
```

## 4. Single box smoke run (loopback, still on Linux)

Loopback skips the NIC but not TCP memory, so RSS and kernel socket memory per socket are valid;
throughput is not.

```bash
export CARGO_TARGET_DIR=$PWD/target
for v in axum-tuned axum-default fastws; do
  for n in 10000 50000 100000; do
    python3 spikes/ws-mem/scripts/bench.py idle --variant $v --n $n --ramp 2000 \
      --source-ips 127.0.0.2,127.0.0.3,127.0.0.4 >> spikes/ws-mem/results/linux-idle.jsonl
  done
done
python3 spikes/ws-mem/scripts/bench.py idle --n 50000 --ramp 2000 --fanout-k 20000 --fanout-interval-ms 100 \
  --source-ips 127.0.0.2,127.0.0.3
python3 spikes/ws-mem/scripts/bench.py churn --workers 64 --secs 30 --source-ips 127.0.0.2,127.0.0.3
python3 spikes/ws-mem/scripts/bench.py churn --workers 64 --secs 30 --no-pq --source-ips 127.0.0.2,127.0.0.3
```

`bench.py` records RSS and jemalloc deltas per socket, idle CPU per heartbeat, CPU per delivered
fan-out frame and handshake CPU. On Linux its `kernel_net_kb_delta` is the growth of
`/proc/net/sockstat` TCP `mem` (client and server ends together: divide by 2N for one end).

## 5. Real two-host run (the number that counts)

```bash
# server box (listens on all interfaces; metrics are its stdout `stats` lines)
./target/release/server --variant axum-tuned --bind 0.0.0.0 --base-port 9443 --ports 8 | tee server.log

# load host A and B (host = server IP; each opens 60k, ramp 1500/s, hold 10 minutes)
./target/release/loadgen --host <server-ip> --conns 60000 --ramp-per-sec 1500 --hold-secs 600 \
  --source-ips 10.0.0.101,10.0.0.102,10.0.0.103
```

Idle RSS per socket: `(rss_kb at N - rss_kb at 0) / N` from two `stats` lines. Kernel memory per
socket on the server box, read before the load and with N sockets established:

```bash
grep -E "^(MemAvailable|Slab|SReclaimable|SUnreclaim)" /proc/meminfo
grep TCP /proc/net/sockstat                     # `mem` is in pages
sudo grep -E "^(TCP|sock_inode_cache|skbuff_head_cache|skbuff_fclone_cache) " /proc/slabinfo
ss -tmn state established '( sport >= :9443 and sport <= :9450 )' | head -20   # skmem per socket
```

Kernel per socket = ((MemAvailable before - MemAvailable after) - RSS growth) / N. Run it at
10k, 50k, 100k, and again with `--move-every-secs 20` on the load hosts.

## 6. Handshake CPU per core

```bash
taskset -c 0 ./target/release/server --workers 1 --bind 0.0.0.0 | tee server.log   # one core
# from a load host, many workers; compare PQ default with --no-pq on both ends
./target/release/loadgen --mode churn --host <server-ip> --churn-workers 128 --churn-secs 30 \
  --source-ips 10.0.0.101,10.0.0.102
```

Handshakes per core-second = `tls_done` delta / `cpu_ms` delta x 1000 between two `stats` lines.
Also run `perf stat -p $(pgrep server) -- sleep 20` and `perf top -p $(pgrep server)` once per
scenario; softirq load shows in `mpstat -P ALL 1` (the interesting Linux-only number for the
fan-out).

## 7. What to record in `docs/CAPACITY.md`

For each scenario: box (CPU, RAM, kernel version), date, exact command, variant, N, RSS per
socket, jemalloc allocated per socket, kernel memory per socket, idle CPU, CPU per delivered
frame, handshakes per core-second, `accept_errors` and `tls_failed`. Label measured numbers with
the box, and the 100k line as measured only if a run reached it with all connections open.
