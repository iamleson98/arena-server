import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { openDatabase, type Db } from '../../src/lib/server/db/connection.ts';
import { migrateDb } from '../../src/lib/server/db/migrate.ts';
import { syncJob, syncRun } from '../../src/lib/server/db/schema.ts';
import { LichessError } from '../../src/lib/server/lichess/errors.ts';
import { lastCheckKey, lastSuccessKey } from '../../src/lib/server/sync/health.ts';
import { Scheduler } from '../../src/lib/server/sync/scheduler.ts';
import { getJson } from '../../src/lib/server/sync/state.ts';
import type { JobContext, JobDefinition, JobResult } from '../../src/lib/server/sync/types.ts';

const START = Date.UTC(2026, 10, 17, 12);
const HOUR = 3_600_000;

let db: Db;
let clock: { now: number };
beforeEach(() => {
	db = openDatabase(':memory:');
	migrateDb(db);
	clock = { now: START };
});
afterEach(() => {
	vi.useRealTimers();
	db.$client.close();
});

function scheduler(jobs: JobDefinition[], now = () => clock.now) {
	return new Scheduler({
		db,
		jobs,
		context: {} as Omit<JobContext, 'now' | 'signal'>,
		now
	});
}

const job = (name: string, run: JobDefinition['run'], cadenceMs = HOUR): JobDefinition => ({
	name,
	cadenceMs,
	run
});
const nextRun = (name: string) =>
	db.select().from(syncJob).where(eq(syncJob.name, name)).get()!.nextRunAt;
const runs = (name: string) => db.select().from(syncRun).where(eq(syncRun.jobName, name)).all();

async function tick(s: Scheduler) {
	await s.tick();
	await s.settled();
}

describe('scheduler', () => {
	it('registers jobs, runs a due job once and persists the next deadline', async () => {
		const run = vi.fn(async (): Promise<JobResult> => ({ items: 7 }));
		const s = scheduler([job('a', run)]);
		s.start();
		await tick(s);
		await tick(s);
		expect(run).toHaveBeenCalledTimes(1);
		expect(nextRun('a')).toBe(START + HOUR);
		expect(runs('a')).toMatchObject([{ status: 'ok', items: 7, durationMs: 0 }]);
		await s.stop();
	});

	it('fires a deadline once when the clock jumps far past it', async () => {
		const run = vi.fn(async (): Promise<JobResult> => ({ items: 1 }));
		const s = scheduler([job('a', run)]);
		s.start();
		await tick(s);
		clock.now += 10 * 24 * HOUR;
		await tick(s);
		await tick(s);
		expect(run).toHaveBeenCalledTimes(2);
		expect(nextRun('a')).toBe(clock.now + HOUR);
		await s.stop();
	});

	it('lets only one of two schedulers claim a due job (compare-and-set)', async () => {
		const run = vi.fn(async (): Promise<JobResult> => ({ items: 1 }));
		const first = scheduler([job('a', run)]);
		const second = scheduler([job('a', run)]);
		first.start();
		second.start();
		await first.tick();
		await second.tick();
		await Promise.all([first.settled(), second.settled()]);
		expect(run).toHaveBeenCalledTimes(1);
		await Promise.all([first.stop(), second.stop()]);
	});

	it('does not start a job again while the previous run is still going', async () => {
		let release!: () => void;
		const run = vi.fn(
			() =>
				new Promise<JobResult>((resolve) => {
					release = () => resolve({ items: 1 });
				})
		);
		const s = scheduler([job('slow', run, 1000)]);
		s.start();
		await s.tick();
		clock.now += 5000;
		await s.tick();
		expect(run).toHaveBeenCalledTimes(1);
		release();
		await s.settled();
		await s.stop();
	});

	it('records a skipped or partial run as a check, never as a success', async () => {
		const s = scheduler([
			job('idle', async () => ({ items: 0, skipped: true })),
			job('half', async () => ({ items: 3, partial: true })),
			job('full', async () => ({ items: 3 }))
		]);
		s.start();
		await tick(s);
		expect(runs('idle')).toHaveLength(0);
		expect(runs('half')).toMatchObject([{ status: 'ok', items: 3 }]);
		for (const name of ['idle', 'half']) {
			expect(getJson<number>(db, lastSuccessKey(name))).toBeUndefined();
			expect(getJson<number>(db, lastCheckKey(name))).toBe(START);
		}
		expect(getJson<number>(db, lastSuccessKey('full'))).toBe(START);
		await s.stop();
	});

	it('makes a deadline in the far future due again after the clock jumped backwards', async () => {
		const run = vi.fn(async (): Promise<JobResult> => ({ items: 1 }));
		const s = scheduler([job('a', run)]);
		s.start();
		await tick(s);
		expect(nextRun('a')).toBe(START + HOUR);
		clock.now = START - 5 * 24 * HOUR; // the clock jumped back five days
		await tick(s);
		expect(run).toHaveBeenCalledTimes(2);
		expect(nextRun('a')).toBe(clock.now + HOUR);
		clock.now += 30 * 60_000; // a legitimate deadline is left alone
		await tick(s);
		expect(run).toHaveBeenCalledTimes(2);
		await s.stop();
	});

	it('never lets a failing bookkeeping write become an unhandled rejection', async () => {
		const s = scheduler([
			job('closer', async () => {
				db.$client.close(); // every write after the job now fails
				return { items: 1 };
			})
		]);
		s.start();
		await s.tick();
		await expect(s.settled()).resolves.toBeUndefined();
		await s.stop();
	});

	it('records failures with a growing backoff and recovers', async () => {
		let fail = true;
		const s = scheduler([
			job(
				'flaky',
				async () => {
					if (fail) throw new Error('boom');
					return { items: 1 };
				},
				60_000
			)
		]);
		s.start();
		await tick(s);
		expect(runs('flaky')[0]).toMatchObject({ status: 'failed', error: 'boom' });
		expect(nextRun('flaky')).toBe(START + 120_000);
		clock.now = nextRun('flaky');
		await tick(s);
		expect(nextRun('flaky')).toBe(clock.now + 240_000);
		fail = false;
		clock.now = nextRun('flaky');
		await tick(s);
		expect(nextRun('flaky')).toBe(clock.now + 60_000);
		await s.stop();
	});

	it('records a 429 as paused and waits for the end of the pause', async () => {
		const s = scheduler([
			job(
				'lane',
				async () => {
					throw new LichessError('paused', 'paused', {
						status: 429,
						pausedUntil: START + 5 * 60_000
					});
				},
				60_000
			)
		]);
		s.start();
		await tick(s);
		expect(runs('lane')[0]).toMatchObject({ status: 'paused', pausedMs: 5 * 60_000 });
		expect(nextRun('lane')).toBe(START + 5 * 60_000);
		await s.stop();
	});

	it('closes runs left open by a crashed process at start', async () => {
		db.insert(syncRun)
			.values({ id: 'old', jobName: 'a', startedAt: 1, status: 'running' })
			.run();
		const s = scheduler([job('a', async () => ({ items: 0 }))]);
		s.start();
		await s.stop();
		expect(db.select().from(syncRun).where(eq(syncRun.id, 'old')).get()).toMatchObject({
			status: 'failed',
			error: 'interrupted'
		});
	});

	it('aborts a running job on stop and reruns it at the next boot', async () => {
		let seen: AbortSignal | undefined;
		const s = scheduler([
			job('stream', (context) => {
				seen = context.signal;
				return new Promise<JobResult>((_, reject) =>
					context.signal.addEventListener('abort', () =>
						reject(new LichessError('aborted', 'stopped'))
					)
				);
			})
		]);
		s.start();
		await s.tick();
		await s.stop();
		expect(seen?.aborted).toBe(true);
		expect(runs('stream')[0]).toMatchObject({ status: 'failed', error: 'shutdown' });
		expect(nextRun('stream')).toBe(START);
		await s.tick();
		expect(runs('stream')).toHaveLength(1);
	});

	it('stops a hung job when its time budget is spent', async () => {
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
		const s = scheduler([
			{
				name: 'hung',
				cadenceMs: HOUR,
				budgetMs: 5000,
				run: (context) =>
					new Promise<JobResult>((_, reject) =>
						context.signal.addEventListener('abort', () =>
							reject(new LichessError('aborted', 'x'))
						)
					)
			}
		]);
		s.start();
		await s.tick();
		await vi.advanceTimersByTimeAsync(5000);
		await s.settled();
		expect(runs('hung')[0]).toMatchObject({ status: 'failed', error: 'time budget exceeded' });
		await s.stop();
	});
});

describe('the tick', () => {
	it('is one interval per second and no deadline holds a timer', async () => {
		vi.useFakeTimers();
		vi.setSystemTime(START);
		const run = vi.fn(async (): Promise<JobResult> => ({ items: 1 }));
		const s = scheduler([job('hourly', run)], () => Date.now());
		s.start();
		expect(vi.getTimerCount()).toBe(1);
		await vi.advanceTimersByTimeAsync(3000);
		expect(run).toHaveBeenCalledTimes(1);
		expect(vi.getTimerCount()).toBe(1);
		await vi.advanceTimersByTimeAsync(HOUR);
		expect(run).toHaveBeenCalledTimes(2);
		await s.stop();
		expect(vi.getTimerCount()).toBe(0);
	});
});
