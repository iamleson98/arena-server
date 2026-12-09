import { and, asc, count, eq, gt, inArray, isNotNull, sql } from 'drizzle-orm';
import type { ArenaClient, CallOptions } from '../arena/client.ts';
import { ArenaApiError } from '../arena/errors.ts';
import { ARENA_FEED_JOB, FEED_HEAD_KEY, FEED_SEQ_KEY, isPerfCode } from '../arena/types.ts';
import type { Db } from '../db/connection.ts';
import { game, gameSide, ratingDirty, syncJob, syncState } from '../db/schema.ts';
import { logger } from '../http/logger.ts';
import { audit } from '../standings/audit.ts';
import { lastCheckKey, lastErrorKey, lastSuccessKey } from './health.ts';
import { FENCE_MISMATCH } from './jobs/arena-feed.ts';
import { deleteState, getJson, getState, setState, type Conn } from './state.ts';

// Recovery after arena is restored from an older backup (RUNBOOK "arena restored: re-anchor the
// feed"). Arena's archive is then a prefix of what the portal mirrored: games up to some `seq`
// are still served, the later ones are gone and their `seq` values will be reused by new games.
// The feed's fence notices it and stops; this finds the last mirrored game arena still serves (a
// binary search over the mirror's own rows, one `GET /api/v1/games/{id}` per step), then drops
// the mirrored games after it and moves the cursor back to it, so the feed resumes there.

/** A re-anchor that could not finish; nothing was changed. */
export class ReanchorError extends Error {
	constructor(message: string) {
		super(`re-anchor: ${message}`);
		this.name = 'ReanchorError';
	}
}

/**
 * Whether the feed is stopped by its fence: its last error is a fence mismatch, newer than its
 * last success or check. The admin re-anchor is offered (and allowed) only then.
 */
export function feedFenceBroken(conn: Conn): boolean {
	const error = getJson<{ at: number; message: string }>(conn, lastErrorKey(ARENA_FEED_JOB));
	if (!error?.message.startsWith(FENCE_MISMATCH)) return false;
	const success = getJson<number>(conn, lastSuccessKey(ARENA_FEED_JOB)) ?? 0;
	const check = getJson<number>(conn, lastCheckKey(ARENA_FEED_JOB)) ?? 0;
	return error.at > Math.max(success, check);
}

/** Lookups one re-anchor may make: 64 covers any mirror (log2 of its row count). */
export const REANCHOR_MAX_LOOKUPS = 64;

export interface ReanchorResult {
	/** The cursor before and after. */
	from: number;
	to: number;
	/** Ids of the mirrored games dropped (their pages are cached under `game:<id>`). */
	droppedGames: string[];
	/** (player, perf) pairs whose rating is refreshed again. */
	remarked: number;
	lookups: number;
}

/** Whether arena still serves this mirrored game at the same position. */
async function stillServed(
	client: ArenaClient,
	row: { id: string; seq: number },
	options: CallOptions
): Promise<boolean> {
	try {
		const served = await client.game(row.id, options);
		return served.seq === row.seq;
	} catch (error) {
		if (error instanceof ArenaApiError && error.code === 'not-found') return false;
		throw error;
	}
}

/**
 * Finds the highest mirrored `seq` whose game arena still serves, then in one transaction: drops
 * the `game` and `game_side` rows after it, marks the ratings of their players for a refresh,
 * moves the cursor and the head back to it (compare-and-set against the cursor read at the
 * start), makes the feed due now and appends an audit row. Throws `ReanchorError` when the
 * cursor moved meanwhile or the search needs more than `REANCHOR_MAX_LOOKUPS` requests, and an
 * `ArenaError` when arena cannot answer. Admin action: the caller holds the step-up.
 */
export async function reanchorFeed(
	db: Db,
	client: ArenaClient,
	actor: string,
	now: number,
	options: CallOptions = {}
): Promise<ReanchorResult> {
	const from = Number(getState(db, FEED_SEQ_KEY) ?? '0');
	// The mirrored games in `seq` order; arena serves a prefix of them. Binary search over their
	// rank for the length of that prefix: at most log2(games + 1) lookups.
	const rowAt = (rank: number) =>
		db
			.select({ id: game.id, seq: game.seq })
			.from(game)
			.orderBy(asc(game.seq))
			.limit(1)
			.offset(rank)
			.get();
	let lo = 0;
	let hi = db.select({ n: count() }).from(game).get()?.n ?? 0;
	let lookups = 0;
	while (lo < hi) {
		if (++lookups > REANCHOR_MAX_LOOKUPS) {
			throw new ReanchorError(`no answer within ${REANCHOR_MAX_LOOKUPS} lookups`);
		}
		const mid = Math.floor((lo + hi) / 2);
		const row = rowAt(mid);
		if (row && (await stillServed(client, row, options))) lo = mid + 1;
		else hi = mid;
	}
	const anchor = lo === 0 ? undefined : rowAt(lo - 1);
	const good = anchor?.seq ?? 0;
	const goodId = anchor?.id ?? '';
	const to = good;
	const result = db.transaction((tx) => {
		const dropped = tx.select({ id: game.id }).from(game).where(gt(game.seq, to)).all();
		const droppedIds = dropped.map((row) => row.id);
		const pairs = new Map<string, { userId: number; perf: number }>();
		for (let i = 0; i < droppedIds.length; i += 500) {
			const ids = droppedIds.slice(i, i + 500);
			for (const side of tx
				.select({ userId: gameSide.userId, perf: gameSide.perf })
				.from(gameSide)
				.where(and(inArray(gameSide.gameId, ids), isNotNull(gameSide.ratingAfter)))
				.all()) {
				if (isPerfCode(side.perf)) pairs.set(`${side.userId}:${side.perf}`, side);
			}
			tx.delete(gameSide).where(inArray(gameSide.gameId, ids)).run();
		}
		tx.delete(game).where(gt(game.seq, to)).run();
		// Every mark now holds a seq at most `to`, so a game arriving after the re-anchor (seq above
		// `to`) always changes the mark a rating fetch in flight compares against.
		tx.update(ratingDirty).set({ seq: to }).where(gt(ratingDirty.seq, to)).run();
		for (const pair of pairs.values()) {
			tx.insert(ratingDirty)
				.values({ ...pair, seq: to })
				.onConflictDoUpdate({
					target: [ratingDirty.userId, ratingDirty.perf],
					set: { seq: sql`${to}` }
				})
				.run();
		}
		const moved = tx
			.update(syncState)
			.set({ value: String(to), updatedAt: now })
			.where(and(eq(syncState.key, FEED_SEQ_KEY), eq(syncState.value, String(from))))
			.run();
		if (moved.changes !== 1) throw new ReanchorError('the feed cursor moved meanwhile');
		setState(tx, FEED_HEAD_KEY, goodId, now);
		// the fence failure is handled (and audited here); the feed is in its failure back-off:
		// let it resume at the scheduler's next tick
		deleteState(tx, lastErrorKey(ARENA_FEED_JOB));
		tx.update(syncJob).set({ nextRunAt: now }).where(eq(syncJob.name, ARENA_FEED_JOB)).run();
		audit(tx, {
			at: now,
			actor,
			action: 'arena.feed_reanchor',
			target: 'arena_feed',
			payload: { from, to, droppedGames: droppedIds.length, remarked: pairs.size, lookups }
		});
		return { from, to, droppedGames: droppedIds, remarked: pairs.size, lookups };
	});
	logger.warn(
		{ from, to, dropped: result.droppedGames.length, lookups },
		'arena feed re-anchored'
	);
	return result;
}
