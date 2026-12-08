import { dbOptimizeJob } from '../db/jobs.ts';
import { sponsorStatsFlushJob } from '../sponsors/jobs.ts';
import { STANDINGS_JOBS } from '../standings/jobs.ts';
import type { JobDefinition } from './types.ts';

/** Every job the scheduler runs: the standings jobs, the sponsor statistics flush, `PRAGMA optimize`. */
export const REGISTERED_JOBS: readonly JobDefinition[] = [
	...STANDINGS_JOBS,
	sponsorStatsFlushJob,
	dbOptimizeJob
];
