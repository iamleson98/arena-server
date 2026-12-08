import { availableParallelism } from 'node:os';
import { performance } from 'node:perf_hooks';
import { hashPassword, verifyPassword } from '../../src/lib/server/auth/password.ts';

/**
 * Sign-in hashing throughput (docs/portal/CAPACITY.md, "Sign-in hashing"): how many password
 * checks per second this process completes with the production scrypt parameters, at each
 * number of checks in flight. Run it on the production host with the production runtime
 * (`node scripts/perf/scrypt-verify.ts`), without `UV_THREADPOOL_SIZE`, so libuv keeps its
 * default pool of 4 threads; `authLimits.signinGlobal` is sized from the result.
 *
 * Arguments: seconds per level (default 5), then the in-flight levels (default 1 4 8 16).
 */
const [secondsArg, ...levelArgs] = process.argv.slice(2);
const seconds = Number(secondsArg ?? 5);
const levels = levelArgs.length > 0 ? levelArgs.map(Number) : [1, 4, 8, 16];
const PASSWORD = 'correct horse battery staple';

async function run(inFlight: number, hash: string): Promise<{ perSecond: number; p50: number }> {
	const durations: number[] = [];
	const end = performance.now() + seconds * 1000;
	const worker = async () => {
		while (performance.now() < end) {
			const start = performance.now();
			if (!(await verifyPassword(PASSWORD, hash))) throw new Error('verify failed');
			durations.push(performance.now() - start);
		}
	};
	const started = performance.now();
	await Promise.all(Array.from({ length: inFlight }, worker));
	const elapsed = (performance.now() - started) / 1000;
	durations.sort((a, b) => a - b);
	return {
		perSecond: durations.length / elapsed,
		p50: durations[Math.floor(durations.length / 2)] ?? 0
	};
}

const hash = await hashPassword(PASSWORD);
const runtime = 'Bun' in globalThis ? 'bun' : `node ${process.version}`;
console.log(
	`${runtime}, ${availableParallelism()} cores, UV_THREADPOOL_SIZE=${process.env.UV_THREADPOOL_SIZE ?? 'default'}`
);
for (const inFlight of levels) {
	const { perSecond, p50 } = await run(inFlight, hash);
	console.log(
		`in flight ${inFlight}: ${perSecond.toFixed(1)} checks/s, median ${p50.toFixed(1)} ms`
	);
}
