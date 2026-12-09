import { dbOptimizeJob } from '../db/jobs.ts';
import { sponsorStatsFlushJob } from '../sponsors/jobs.ts';
import { STANDINGS_JOBS } from '../standings/jobs.ts';
import { arenaFeedJob } from './jobs/arena-feed.ts';
import { arenaLeaderboardJob } from './jobs/arena-leaderboard.ts';
import { arenaRatingsJob } from './jobs/arena-ratings.ts';
import { syncRunPruneJob } from './jobs/sync-run-prune.ts';
import type { JobDefinition } from './types.ts';

/**
 * Every job the scheduler runs: the arena mirror (feed, ratings, leaderboards), the season
 * standings jobs, the sponsor statistics flush, `PRAGMA optimize` and the `sync_run` pruning.
 */
export const REGISTERED_JOBS: readonly JobDefinition[] = [
	arenaFeedJob,
	arenaRatingsJob,
	arenaLeaderboardJob,
	...STANDINGS_JOBS,
	sponsorStatsFlushJob,
	dbOptimizeJob,
	syncRunPruneJob
];
