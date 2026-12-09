import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { asc } from 'drizzle-orm';
import type { Db } from '../../src/lib/server/db/connection.ts';
import { syncRun } from '../../src/lib/server/db/schema.ts';
import {
	createSyncRunPruneJob,
	SYNC_RUN_KEEP_MS
} from '../../src/lib/server/sync/jobs/sync-run-prune.ts';
import { jobContext, T0, testDb, useFakeClock } from './arena-world.ts';

let db: Db;
beforeEach(() => {
	useFakeClock();
	db = testDb();
});
afterEach(() => {
	vi.useRealTimers();
	db.$client.close();
});

const addRuns = (job: string, count: number, startedAt: number) =>
	db
		.insert(syncRun)
		.values(
			Array.from({ length: count }, (_, i) => ({
				id: `${job}-${startedAt}-${i}`,
				jobName: job,
				startedAt,
				status: 'ok'
			}))
		)
		.run();

describe('sync_run_prune', () => {
	it('deletes runs older than seven days of every job, in batches', async () => {
		const old = T0 - SYNC_RUN_KEEP_MS - 1;
		addRuns('arena_feed', 25, old);
		addRuns('arena_feed', 3, T0 - SYNC_RUN_KEEP_MS);
		addRuns('retired_job', 4, old);
		addRuns('arena_leaderboard', 2, T0 - 1000);
		const result = await createSyncRunPruneJob(10).run(jobContext(db));
		expect(result).toEqual({ items: 29 });
		const left = db
			.select({ job: syncRun.jobName, at: syncRun.startedAt })
			.from(syncRun)
			.orderBy(asc(syncRun.jobName))
			.all();
		expect(left).toHaveLength(5);
		expect(left.every((row) => row.at >= T0 - SYNC_RUN_KEEP_MS)).toBe(true);
		expect(await createSyncRunPruneJob(10).run(jobContext(db))).toEqual({ items: 0 });
	});

	it('stops at a batch boundary on shutdown', async () => {
		addRuns('arena_feed', 25, T0 - SYNC_RUN_KEEP_MS - 1);
		const controller = new AbortController();
		controller.abort();
		await expect(
			createSyncRunPruneJob(10).run(jobContext(db, controller.signal))
		).rejects.toThrow();
		expect(db.select().from(syncRun).all()).toHaveLength(25);
	});
});
