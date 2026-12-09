import { and, asc, eq } from 'drizzle-orm';
import {
	ARENA_LEADERBOARD_JOB,
	leaderboardMetaKey,
	perfCode,
	type LeaderboardMeta
} from '../arena/types.ts';
import type { Db } from '../db/connection.ts';
import { leaderboardEntry, user } from '../db/schema.ts';
import { getJson } from '../sync/state.ts';
import { mirrorHealth } from './common.ts';
import type { LeaderboardModel, PerfSlug } from './types.ts';

/**
 * Arena's leaderboard of one perf as last mirrored, with portal names. Rows of accounts that are
 * gone or disabled are left out (their rank stays arena's).
 */
export function getLeaderboard(db: Db, perf: PerfSlug, now: number = Date.now()): LeaderboardModel {
	const code = perfCode(perf);
	const rows =
		code === undefined
			? []
			: db
					.select({
						rank: leaderboardEntry.rank,
						name: user.displayName,
						rating: leaderboardEntry.rating,
						rd: leaderboardEntry.rd,
						games: leaderboardEntry.games,
						lastMs: leaderboardEntry.lastMs
					})
					.from(leaderboardEntry)
					.innerJoin(user, eq(user.id, leaderboardEntry.userId))
					.where(and(eq(leaderboardEntry.perf, code), eq(user.disabled, false)))
					.orderBy(asc(leaderboardEntry.rank))
					.all();
	const meta =
		code === undefined ? undefined : getJson<LeaderboardMeta>(db, leaderboardMetaKey(code));
	return {
		serverNow: now,
		perf,
		rows,
		meta: meta ?? null,
		mirror: mirrorHealth(db, ARENA_LEADERBOARD_JOB, now)
	};
}
