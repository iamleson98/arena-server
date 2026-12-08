import { performance } from 'node:perf_hooks';
import { ticketLimits } from '../../src/lib/server/ticket/grant.ts';

/**
 * Heap held by the ticket limiter when every key is in use (docs/portal/CAPACITY.md, "Ticket
 * limiter"): one ticket for each of `maxKeys` distinct players, as a mass reconnect after an
 * arena restart would take them. Run with a forced collector before and after:
 * `node --expose-gc scripts/perf/ticket-limiter.ts` (production runtime) or
 * `bun scripts/perf/ticket-limiter.ts`.
 *
 * Argument: the number of players (default 100000, the limiter's `maxKeys`).
 */
const players = Number(process.argv[2] ?? 100_000);
const runtime = globalThis as { gc?: () => void; Bun?: { gc(force: boolean): void } };
const collect = (): void => {
	if (runtime.Bun) runtime.Bun.gc(true);
	else if (runtime.gc) runtime.gc();
	else throw new Error('run node with --expose-gc');
};

const limiter = ticketLimits.user;
collect();
const before = process.memoryUsage().heapUsed;
const start = performance.now();
// user ids as the route passes them: decimal strings
for (let id = 1; id <= players; id++) limiter.take(String(1_000_000 + id), 1_000);
const fillMs = performance.now() - start;
collect();
const held = process.memoryUsage().heapUsed - before;
if (limiter.size() !== players) throw new Error(`the limiter holds ${limiter.size()} keys`);

const version = process.versions.bun ? `Bun ${process.versions.bun}` : `Node ${process.version}`;
console.log(
	`${version}: ${players} keys, ${(held / 1e6).toFixed(1)} MB of heap (${Math.round(held / players)} B per key), filled in ${fillMs.toFixed(0)} ms`
);
