import { sponsorStatsFlushJob } from '../sponsors/jobs.ts';
import { STANDINGS_JOBS } from '../standings/jobs.ts';
import type { JobDefinition } from './types.ts';

/** Every job the scheduler runs: the standings jobs and the sponsor statistics flush. */
export const REGISTERED_JOBS: readonly JobDefinition[] = [...STANDINGS_JOBS, sponsorStatsFlushJob];
