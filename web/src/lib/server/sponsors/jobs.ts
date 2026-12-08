import type { JobDefinition } from '../sync/types.ts';
import { sponsorStats } from './runtime.ts';
import { flushSponsorStats } from './stats.ts';

/**
 * Writes the in-memory click and impression counters to `sponsor_stat` (UTC day rows) every
 * minute. Idle when nothing was counted: that is a healthy run.
 */
export const sponsorStatsFlushJob: JobDefinition = {
	name: 'sponsor_stats_flush',
	cadenceMs: 60_000,
	onDemand: true,
	maxBackoffMs: 60_000,
	run({ db }) {
		const { rows } = flushSponsorStats(db, sponsorStats());
		return Promise.resolve(rows === 0 ? { items: 0, skipped: true } : { items: rows });
	}
};
