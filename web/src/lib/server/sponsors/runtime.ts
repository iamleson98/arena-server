import { db } from '../db/index.ts';
import { logger } from '../http/logger.ts';
import { SponsorStats, flushSponsorStats } from './stats.ts';

let current: SponsorStats | undefined;

/**
 * The counters of this process. The first use registers a flush on adapter-node's graceful
 * shutdown (synchronous, so it finishes inside the event); a crash loses at most a minute of
 * estimates.
 */
export function sponsorStats(): SponsorStats {
	if (current) return current;
	const stats = new SponsorStats();
	current = stats;
	process.once('sveltekit:shutdown', () => {
		try {
			flushSponsorStats(db(), stats);
		} catch (error) {
			logger.warn(
				{ detail: error instanceof Error ? error.name : 'unknown' },
				'sponsor stats not flushed on shutdown'
			);
		}
	});
	return stats;
}
