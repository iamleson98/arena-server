#!/usr/bin/env python3
"""Renders bench.py JSON lines (stdin or files) as Markdown tables."""
import fileinput
import json


def main():
    idle, churn = [], []
    for line in fileinput.input():
        row = json.loads(line)
        (idle if row["args"]["mode"] == "idle" else churn).append(row)

    print("| variant | N | RSS KB/socket | jemalloc alloc KB/socket | jemalloc resident KB/socket | idle CPU % core | idle us/heartbeat | fan-out us/frame |")
    print("|---|---|---|---|---|---|---|---|")
    for r in idle:
        a, x = r["args"], r["result"]
        fan = x.get("fanout_cpu_us_per_delivered_frame", "")
        print(f"| {a['variant']} | {int(x['sockets'])} | {x['rss_per_socket_kb']} | {x['jemalloc_allocated_per_socket_kb']} "
              f"| {x['jemalloc_resident_per_socket_kb']} | {x['idle_cpu_pct_of_core']} | {x['idle_cpu_us_per_frame_in']} | {fan} |")
    if churn:
        print()
        print("| variant | key exchange | handshakes/s | server CPU ms/handshake | handshakes per core-s | p50 ms | p99 ms | failed |")
        print("|---|---|---|---|---|---|---|---|")
        for r in churn:
            a, x = r["args"], r["result"]
            kx = "classical (no PQ)" if a["no_pq"] else "rustls default (ML-KEM hybrid)"
            print(f"| {a['variant']} | {kx} | {x['handshakes_per_s']} | {x['server_cpu_ms_per_handshake']} "
                  f"| {x['handshakes_per_core_s']} | {x['hs_p50_ms']} | {x['hs_p99_ms']} | {x['failed']} |")


if __name__ == "__main__":
    main()
