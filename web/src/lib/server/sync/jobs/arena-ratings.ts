import { and, asc, eq } from 'drizzle-orm';
import { arenaClient, type ArenaClient } from '../../arena/client.ts';
import { ArenaApiError, ArenaSchemaError } from '../../arena/errors.ts';
import { ARENA_RATINGS_JOB, isPerfCode } from '../../arena/types.ts';
import { playerRating, ratingDirty } from '../../db/schema.ts';
import { logger } from '../../http/logger.ts';
import type { Conn } from '../state.ts';
import type { JobDefinition } from '../types.ts';

// Refreshes `player_rating` for the (user, perf) pairs the feed marked in `rating_dirty`. Each
// mark carries the feed `seq` of the newest applied game seen; it is deleted only if it still
// holds the `seq` this run read, in the same transaction as the upsert. A game mirrored while
// the fetch was in flight raises the `seq`, so the mark survives and the next run fetches again:
// a rating read before that game never stands as the final value. Runs are serial (one per job,
// one sync process), so an older fetch can never land after a newer one.

export const RATINGS_CADENCE_MS = 5000;
export const RATINGS_BATCH = 50;

const clearMark = (conn: Conn, user: number, perf: number, seenSeq: number) =>
	conn
		.delete(ratingDirty)
		.where(
			and(
				eq(ratingDirty.userId, user),
				eq(ratingDirty.perf, perf),
				eq(ratingDirty.seq, seenSeq)
			)
		)
		.run();

export function createArenaRatingsJob(client: () => ArenaClient = arenaClient): JobDefinition {
	return {
		name: ARENA_RATINGS_JOB,
		cadenceMs: RATINGS_CADENCE_MS,
		onDemand: true,
		budgetMs: 120_000,
		maxBackoffMs: 60_000,
		async run({ db, now, signal }) {
			const marks = db
				.select()
				.from(ratingDirty)
				.orderBy(asc(ratingDirty.seq))
				.limit(RATINGS_BATCH)
				.all();
			if (marks.length === 0) return { items: 0, skipped: true };
			const api = client();
			const options = { signal, pauses: { ms: 0 } };
			let items = 0;
			let failedItems = 0;
			for (const mark of marks) {
				if (!isPerfCode(mark.perf)) {
					// the feed only marks known perfs; a stray row would be refused by arena forever
					clearMark(db, mark.userId, mark.perf, mark.seq);
					failedItems++;
					continue;
				}
				let row;
				try {
					row = await api.rating(mark.userId, mark.perf, options);
				} catch (error) {
					// A refused request (400) or an answer that does not match the schema is this
					// item's fault: count it and drop the mark, so it cannot block the queue (the
					// player's next game marks it again). Anything else (401, 429, 5xx, a body that
					// is not JSON, network, timeout, shutdown) fails the run.
					const itemFault =
						error instanceof ArenaSchemaError ||
						(error instanceof ArenaApiError && error.status === 400);
					if (!itemFault) throw error;
					logger.warn(
						{ perf: mark.perf, err: (error as Error).message },
						'arena rating not usable: mark dropped'
					);
					clearMark(db, mark.userId, mark.perf, mark.seq);
					failedItems++;
					continue;
				}
				const at = now();
				db.transaction((tx) => {
					if (row) {
						const values = {
							rating: row.rating,
							rd: row.rd,
							provisional: row.provisional,
							games: row.games,
							lastMs: row.last_ms,
							syncedAt: at
						};
						tx.insert(playerRating)
							.values({ userId: mark.userId, perf: mark.perf, ...values })
							.onConflictDoUpdate({
								target: [playerRating.userId, playerRating.perf],
								set: values
							})
							.run();
					}
					const cleared = clearMark(tx, mark.userId, mark.perf, mark.seq).changes === 1;
					// arena has no row (a restored arena, an erased player): the mirror follows it
					if (!row && cleared) {
						tx.delete(playerRating)
							.where(
								and(
									eq(playerRating.userId, mark.userId),
									eq(playerRating.perf, mark.perf)
								)
							)
							.run();
					}
				});
				if (row) items++;
				else failedItems++; // arena has no rating row for a player it rated: counted
			}
			return {
				items,
				failedItems,
				pausedMs: options.pauses.ms,
				...(marks.length === RATINGS_BATCH ? { nextRunAt: now() } : {})
			};
		}
	};
}

export const arenaRatingsJob = createArenaRatingsJob();
