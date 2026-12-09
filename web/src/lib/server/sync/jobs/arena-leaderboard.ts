import { eq } from 'drizzle-orm';
import { arenaClient, type ArenaBoard, type ArenaClient } from '../../arena/client.ts';
import { ArenaApiError, ArenaProtocolError } from '../../arena/errors.ts';
import {
	ARENA_LEADERBOARD_JOB,
	leaderboardMetaKey,
	PERF_CODES,
	type LeaderboardMeta,
	type PerfCode
} from '../../arena/types.ts';
import type { Db } from '../../db/connection.ts';
import { leaderboardEntry } from '../../db/schema.ts';
import { logger } from '../../http/logger.ts';
import { setJson } from '../state.ts';
import type { JobDefinition } from '../types.ts';

// Mirrors arena's public leaderboard of every perf, one call per perf. A perf's rows and its meta
// (`arena_leaderboard:<code>`) are replaced together in one transaction; a perf arena cannot
// answer now (`503`) or answers badly keeps its previous rows and counts as a failed item.

export const LEADERBOARD_CADENCE_MS = 60_000;
export const LEADERBOARD_LIMIT = 100;

function replaceBoard(db: Db, perf: PerfCode, board: ArenaBoard, now: number): void {
	const meta: LeaderboardMeta = {
		updatedMs: board.updatedMs,
		minGames: board.minGames,
		maxRd: board.maxRd,
		activeDays: board.activeDays
	};
	db.transaction((tx) => {
		tx.delete(leaderboardEntry).where(eq(leaderboardEntry.perf, perf)).run();
		if (board.rows.length > 0) {
			tx.insert(leaderboardEntry)
				.values(
					board.rows.map((row) => ({
						perf,
						rank: row.rank,
						userId: row.u,
						rating: row.r,
						rd: row.rd,
						games: row.games,
						lastMs: row.last_ms
					}))
				)
				.run();
		}
		setJson(tx, leaderboardMetaKey(perf), meta, now);
	});
}

export function createArenaLeaderboardJob(client: () => ArenaClient = arenaClient): JobDefinition {
	return {
		name: ARENA_LEADERBOARD_JOB,
		cadenceMs: LEADERBOARD_CADENCE_MS,
		budgetMs: 120_000,
		maxBackoffMs: 300_000,
		async run({ db, now, signal }) {
			const api = client();
			const options = { signal, pauses: { ms: 0 } };
			let items = 0;
			let failedItems = 0;
			for (const perf of PERF_CODES) {
				let board: ArenaBoard;
				try {
					board = await api.leaderboard(perf, LEADERBOARD_LIMIT, options);
				} catch (error) {
					const keepOld =
						error instanceof ArenaProtocolError ||
						(error instanceof ArenaApiError && error.status === 503);
					if (!keepOld) throw error;
					logger.warn(
						{ perf, err: error.message },
						'arena leaderboard kept: not refreshed'
					);
					failedItems++;
					continue;
				}
				replaceBoard(db, perf, board, now());
				items += board.rows.length;
				failedItems += board.invalid;
			}
			return { items, failedItems, pausedMs: options.pauses.ms };
		}
	};
}

export const arenaLeaderboardJob = createArenaLeaderboardJob();
