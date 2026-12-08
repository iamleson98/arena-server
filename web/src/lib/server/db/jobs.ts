import type { JobDefinition } from '../sync/types.ts';

/**
 * `PRAGMA optimize` once an hour, as SQLite recommends for a long-lived connection: it refreshes
 * the planner statistics of the tables whose shape changed (cheap when nothing did).
 */
export const dbOptimizeJob: JobDefinition = {
	name: 'db_optimize',
	cadenceMs: 3_600_000,
	run({ db }) {
		db.$client.pragma('optimize');
		return Promise.resolve({ items: 1 });
	}
};
