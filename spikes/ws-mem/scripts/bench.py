#!/usr/bin/env python3
"""Runs one ws-mem scenario (server + loadgen on this host) and prints one JSON result line.

  bench.py idle  --variant axum-tuned --n 10000 [--fanout-k 2000]
  bench.py churn --variant axum-tuned [--no-pq]

Snapshots come from the server's own `stats` lines (RSS, jemalloc, process CPU), so the numbers
do not depend on `ps` resolution. Linux additionally records kernel socket memory.
"""
import argparse
import json
import os
import re
import subprocess
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
BIN = Path(os.environ.get("CARGO_TARGET_DIR", ROOT / "target")) / "release"


def parse(line):
    return {k: float(v) for k, v in re.findall(r"(\w+)=([0-9.]+)", line)}


def last_stats(log):
    for line in reversed(Path(log).read_text().splitlines()):
        if line.startswith("stats "):
            return parse(line)
    raise SystemExit("no stats line yet")


def kernel_net_kb():
    """Kernel network memory in KB: macOS `netstat -m`, Linux /proc/net/sockstat (TCP pages)."""
    if sys.platform == "darwin":
        out = subprocess.run(["netstat", "-m"], capture_output=True, text=True).stdout
        m = re.search(r"(\d+) KB allocated to network", out)
        return int(m.group(1)) if m else None
    text = Path("/proc/net/sockstat").read_text()
    m = re.search(r"TCP: .* mem (\d+)", text)
    return int(m.group(1)) * os.sysconf("SC_PAGE_SIZE") // 1024 if m else None


def ps_rss_kb(pid):
    return int(subprocess.run(["ps", "-o", "rss=", "-p", str(pid)], capture_output=True, text=True).stdout)


def wait_time_wait():
    """Fixed local ports (--reuse-local-ports) collide with TIME_WAIT left by the previous run."""
    while int(subprocess.run("netstat -an | grep -c TIME_WAIT", shell=True, capture_output=True, text=True).stdout) > 200:
        time.sleep(5)


def start_server(args, log):
    cmd = [str(BIN / "server"), "--variant", args.variant, "--base-port", str(args.base_port), "--ports", str(args.ports)]
    if args.no_pq:
        cmd.append("--no-pq")
    if args.mode == "idle" and args.fanout_k:
        cmd += ["--fanout-k", str(args.fanout_k), "--fanout-after-sockets", str(args.n),
                "--fanout-delay-secs", str(args.settle + args.idle_window + 4), "--fanout-interval-ms", str(args.fanout_interval_ms)]
    proc = subprocess.Popen(cmd, stdout=open(log, "w"), stderr=subprocess.STDOUT)
    time.sleep(3)
    return proc


def loadgen(args, extra, log):
    cmd = [str(BIN / "loadgen"), "--base-port", str(args.base_port), "--ports", str(args.ports)] + extra
    if args.reuse_local_ports:
        cmd.append("--reuse-local-ports")
    if args.source_ips:
        cmd += ["--source-ips", args.source_ips]
    if args.no_pq:
        cmd.append("--no-pq")
    return subprocess.Popen(cmd, stdout=open(log, "w"), stderr=subprocess.STDOUT)


def last_line(log, prefix):
    lines = [l for l in Path(log).read_text().splitlines() if l.startswith(prefix)]
    return parse(lines[-1]) if lines else {}


def run_idle(args, server, slog, llog):
    base, net0, ps0 = last_stats(slog), kernel_net_kb(), ps_rss_kb(server.pid)
    hold = args.settle + args.idle_window + (args.fanout_window + 20 if args.fanout_k else 0)
    extra = ["--mode", "idle", "--conns", str(args.n), "--ramp-per-sec", str(args.ramp), "--hold-secs", str(hold),
             "--hb-secs", str(args.hb), "--move-every-secs", str(args.move_every)]
    gen = loadgen(args, extra, llog)
    deadline = time.time() + args.n / args.ramp + 120
    while last_stats(slog)["open"] < args.n and time.time() < deadline and gen.poll() is None:
        time.sleep(1)
    time.sleep(args.settle)
    s1, net1, ps1 = last_stats(slog), kernel_net_kb(), ps_rss_kb(server.pid)
    time.sleep(args.idle_window)
    s2 = last_stats(slog)
    n = s1["open"]
    dt, dcpu, din = s2["t"] - s1["t"], s2["cpu_ms"] - s1["cpu_ms"], s2["frames_in"] - s1["frames_in"]
    result = {
        "sockets": n,
        "rss_per_socket_kb": round((s1["rss_kb"] - base["rss_kb"]) / n, 2) if n else None,
        "ps_rss_per_socket_kb": round((ps1 - ps0) / n, 2) if n else None,
        "jemalloc_allocated_per_socket_kb": round((s1["j_allocated"] - base["j_allocated"]) / n / 1024, 2) if n else None,
        "jemalloc_active_per_socket_kb": round((s1["j_active"] - base["j_active"]) / n / 1024, 2) if n else None,
        "jemalloc_resident_per_socket_kb": round((s1["j_resident"] - base["j_resident"]) / n / 1024, 2) if n else None,
        "kernel_net_kb_delta": None if net0 is None or net1 is None else net1 - net0,
        "idle_cpu_pct_of_core": round(100 * dcpu / 1000 / dt, 2),
        "idle_cpu_us_per_frame_in": round(1000 * dcpu / din, 1) if din else None,
        "idle_frames_in_per_s": round(din / dt),
        "rss_base_kb": base["rss_kb"], "rss_loaded_kb": s1["rss_kb"],
        "accept_errors": s1["accept_errors"], "tls_failed": s1["tls_failed"],
    }
    if args.fanout_k:
        while last_stats(slog)["fanout_sent"] == 0 and gen.poll() is None:
            time.sleep(0.5)
        time.sleep(3)
        f1 = last_stats(slog)
        time.sleep(args.fanout_window)
        f2 = last_stats(slog)
        dt, dcpu, ddel = f2["t"] - f1["t"], f2["cpu_ms"] - f1["cpu_ms"], f2["delivered"] - f1["delivered"]
        din = f2["frames_in"] - f1["frames_in"]
        hb_cpu = (result["idle_cpu_us_per_frame_in"] or 0) * din / 1000
        result.update({
            "fanout_k": args.fanout_k, "fanout_interval_ms": args.fanout_interval_ms,
            "fanout_delivered_per_s": round(ddel / dt),
            "fanout_cpu_pct_of_core": round(100 * dcpu / 1000 / dt, 1),
            "fanout_cpu_us_per_delivered_frame": round(1000 * (dcpu - hb_cpu) / ddel, 2) if ddel else None,
            "fanout_full_closes": f2["fanout_full"],
            "rss_after_fanout_kb": f2["rss_kb"],
        })
    gen.terminate()
    gen.wait()
    result["loadgen"] = last_line(llog, "progress")
    return result


def run_churn(args, slog, llog):
    s1 = last_stats(slog)
    gen = loadgen(args, ["--mode", "churn", "--churn-workers", str(args.workers), "--churn-secs", str(args.secs)], llog)
    gen.wait()
    time.sleep(2)
    s2 = last_stats(slog)
    done = last_line(llog, "summary")
    cpu_ms, hs = s2["cpu_ms"] - s1["cpu_ms"], s2["tls_done"] - s1["tls_done"]
    return {
        "handshakes": hs, "failed": done.get("failed"),
        "handshakes_per_s": round(done["completed"] / done["t"], 1),
        "server_cpu_ms_per_handshake": round(cpu_ms / hs, 3) if hs else None,
        "handshakes_per_core_s": round(1000 * hs / cpu_ms) if cpu_ms else None,
        "hs_p50_ms": done.get("hs_p50_ms"), "hs_p99_ms": done.get("hs_p99_ms"),
        "tls_failed": s2["tls_failed"], "accept_errors": s2["accept_errors"],
    }


def main():
    p = argparse.ArgumentParser()
    p.add_argument("mode", choices=["idle", "churn"])
    p.add_argument("--variant", default="axum-tuned")
    p.add_argument("--n", type=int, default=1000)
    p.add_argument("--ramp", type=int, default=500)
    p.add_argument("--hb", type=int, default=10)
    p.add_argument("--move-every", type=int, default=0)
    p.add_argument("--settle", type=int, default=8)
    p.add_argument("--idle-window", type=int, default=20)
    p.add_argument("--fanout-k", type=int, default=0)
    p.add_argument("--fanout-interval-ms", type=int, default=100)
    p.add_argument("--fanout-window", type=int, default=20)
    p.add_argument("--workers", type=int, default=32)
    p.add_argument("--secs", type=int, default=20)
    p.add_argument("--base-port", type=int, default=9443)
    p.add_argument("--ports", type=int, default=8)
    p.add_argument("--source-ips", default="", help="comma separated loopback aliases for the client")
    p.add_argument("--reuse-local-ports", action="store_true", help="macOS: lift the 16k ephemeral port cap")
    p.add_argument("--no-pq", action="store_true")
    args = p.parse_args()

    tmp = Path(os.environ.get("BENCH_TMP", "/tmp"))
    slog, llog = tmp / "ws-mem-server.log", tmp / "ws-mem-loadgen.log"
    wait_time_wait()
    server = start_server(args, slog)
    try:
        result = run_idle(args, server, slog, llog) if args.mode == "idle" else run_churn(args, slog, llog)
    finally:
        server.terminate()
        server.wait()
    keys = {k: getattr(args, k) for k in ("mode", "variant", "n", "hb", "no_pq", "fanout_k", "workers")}
    print(json.dumps({"args": keys, "result": result}))


if __name__ == "__main__":
    main()
