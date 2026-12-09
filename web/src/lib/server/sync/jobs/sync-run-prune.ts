import { sql } from 'drizzle-orm';
import { syncRun } from '../../db/schema.ts';
import { yieldToLoop } from '../mirror.ts';
import type { JobDefinition } from '../types.ts';

// `sync_run` gets a row per run that did something (the feed alone can add thousands a day while
// games are played); the health view and the admin sync page read only recent ones. Rows older
// than `SYNC_RUN_KEEP_MS` are deleted per job name through `sync_run_job_idx`, in batches with a
// yield between them so a large backlog never blocks the loop.

export const SYNC_RUN_KEEP_MS = 7 * 24 * 3_600_000;
export const SYNC_RUN_PRUNE_BATCH = 1000;

export function createSyncRunPruneJob(batch = SYNC_RUN_PRUNE_BATCH): JobDefinition {
	return {
		name: 'sync_run_prune',
		cadenceMs: 3_600_000,
		async run({ db, now, signal }) {
			const cutoff = now() - SYNC_RUN_KEEP_MS;
			const jobs = db
				.selectDistinct({ name: syncRun.jobName })
				.from(syncRun)
				.all()
				.map((row) => row.name);
			let items = 0;
			for (const job of jobs) {
				for (;;) {
					signal.throwIfAborted();
					const deleted = db
						.delete(syncRun)
						.where(
							sql`rowid IN (SELECT rowid FROM ${syncRun} WHERE ${syncRun.jobName} = ${job} AND ${syncRun.startedAt} < ${cutoff} LIMIT ${batch})`
						)
						.run().changes;
					items += deleted;
					await yieldToLoop();
					if (deleted < batch) break;
				}
			}
			return { items };
		}
	};
}

export const syncRunPruneJob = createSyncRunPruneJob();
