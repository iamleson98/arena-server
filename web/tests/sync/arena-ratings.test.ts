import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { asc, sql } from 'drizzle-orm';
import type { Db } from '../../src/lib/server/db/connection.ts';
import { playerRating, ratingDirty } from '../../src/lib/server/db/schema.ts';
import { logger } from '../../src/lib/server/http/logger.ts';
import { createArenaFeedJob } from '../../src/lib/server/sync/jobs/arena-feed.ts';
import {
	createArenaRatingsJob,
	RATINGS_BATCH
} from '../../src/lib/server/sync/jobs/arena-ratings.ts';
import { apiError, gameJson } from '../arena/fixtures.ts';
import { FakeArena, jobContext, ratingRow, T0, testDb, useFakeClock } from './arena-world.ts';

let db: Db;
let arena: FakeArena;
const run = () => createArenaRatingsJob(() => arena.client).run(jobContext(db));
const feed = () => createArenaFeedJob(() => arena.client).run(jobContext(db));
const marks = () =>
	db.select().from(ratingDirty).orderBy(asc(ratingDirty.userId), asc(ratingDirty.perf)).all();
const ratings = () => db.select().from(playerRating).orderBy(asc(playerRating.userId)).all();

beforeEach(() => {
	useFakeClock();
	vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
	db = testDb();
	arena = new FakeArena({ retries: 0 });
});
afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
	db.$client.close();
});

describe('arena_ratings', () => {
	it('is an idle check without marks', async () => {
		expect(await run()).toEqual({ items: 0, skipped: true });
		expect(arena.calls).toHaveLength(0);
	});

	it('refreshes the marked ratings and clears the marks', async () => {
		arena.games = [gameJson(1)];
		await feed();
		arena.ratings.set('1:3', ratingRow(1, 3, 1410, 1));
		arena.ratings.set('2:3', ratingRow(2, 3, 1590, 1));
		expect(await run()).toEqual({ items: 2, failedItems: 0, pausedMs: 0 });
		expect(ratings()).toEqual([
			{
				userId: 1,
				perf: 3,
				rating: 1410,
				rd: 120,
				provisional: true,
				games: 1,
				lastMs: T0,
				syncedAt: T0
			},
			{
				userId: 2,
				perf: 3,
				rating: 1590,
				rd: 120,
				provisional: true,
				games: 1,
				lastMs: T0,
				syncedAt: T0
			}
		]);
		expect(marks()).toEqual([]);
		// the next game updates the row in place
		arena.games.push(gameJson(2));
		await feed();
		arena.ratings.set('1:3', ratingRow(1, 3, 1330, 2));
		arena.ratings.set('2:3', ratingRow(2, 3, 1660, 2));
		await run();
		expect(ratings().map((r) => [r.rating, r.games])).toEqual([
			[1330, 2],
			[1660, 2]
		]);
	});

	it('keeps a mark when a newer game arrives while its rating is fetched', async () => {
		arena.games = [gameJson(1)];
		await feed();
		arena.ratings.set('1:3', ratingRow(1, 3, 1410, 1));
		arena.ratings.set('2:3', ratingRow(2, 3, 1590, 1));
		let raced = false;
		arena.override = async (call) => {
			if (raced || !call.path.startsWith('/api/v1/users/1/')) return undefined;
			raced = true;
			// game 2 is mirrored (by the feed job, on its own lane here: this one is busy with
			// the fetch) while arena answers with the rating as of game 1
			arena.games.push(gameJson(2));
			const feeder = new FakeArena();
			feeder.games = arena.games;
			await createArenaFeedJob(() => feeder.client).run(jobContext(db));
			return undefined;
		};
		await run();
		// the stale answer is stored, but its mark survives at the newer seq
		expect(ratings().map((r) => [r.userId, r.games])).toEqual([
			[1, 1],
			[2, 1]
		]);
		expect(marks()).toEqual([
			{ userId: 1, perf: 3, seq: 2 },
			{ userId: 2, perf: 3, seq: 2 }
		]);
		arena.ratings.set('1:3', ratingRow(1, 3, 1330, 2));
		arena.ratings.set('2:3', ratingRow(2, 3, 1660, 2));
		await run();
		expect(ratings().map((r) => [r.userId, r.games])).toEqual([
			[1, 2],
			[2, 2]
		]);
		expect(marks()).toEqual([]);
	});

	it('drops a mark arena has no rating for, or refuses, and counts it', async () => {
		db.insert(ratingDirty)
			.values([
				{ userId: 1, perf: 3, seq: 1 },
				{ userId: 2, perf: 3, seq: 1 },
				{ userId: 3, perf: 3, seq: 1 }
			])
			.run();
		arena.ratings.set('1:3', ratingRow(1, 3, 1500));
		arena.override = (call) =>
			call.path.startsWith('/api/v1/users/3/') ? apiError(400, 'bad-user') : undefined;
		expect(await run()).toEqual({ items: 1, failedItems: 2, pausedMs: 0 });
		expect(marks()).toEqual([]);
	});

	it('drops the mirrored rating when arena no longer has one', async () => {
		arena.games = [gameJson(1)];
		await feed();
		arena.ratings.set('1:3', ratingRow(1, 3, 1410));
		arena.ratings.set('2:3', ratingRow(2, 3, 1590));
		await run();
		arena.ratings.delete('2:3');
		db.insert(ratingDirty).values({ userId: 2, perf: 3, seq: 5 }).run();
		expect(await run()).toMatchObject({ items: 0, failedItems: 1 });
		expect(ratings().map((r) => r.userId)).toEqual([1]);
	});

	it('fails the run on an answer that is not JSON, keeping the mark', async () => {
		db.insert(ratingDirty).values({ userId: 1, perf: 3, seq: 1 }).run();
		arena.override = () => new Response('<html>proxy error</html>', { status: 200 });
		await expect(run()).rejects.toThrow('answer is not JSON');
		expect(marks()).toHaveLength(1);
	});

	it('fails the run and keeps the marks when arena is busy or refuses the key', async () => {
		db.insert(ratingDirty).values({ userId: 1, perf: 3, seq: 1 }).run();
		arena.override = () => apiError(503, 'busy');
		await expect(run()).rejects.toThrow('503 busy');
		arena.override = () => apiError(401, 'unauthorized');
		await expect(run()).rejects.toThrow('401 unauthorized');
		expect(marks()).toHaveLength(1);
	});

	it('takes the oldest marks first and runs again at once when the batch was full', async () => {
		db.insert(ratingDirty)
			.values(
				Array.from({ length: RATINGS_BATCH + 5 }, (_, i) => ({
					userId: i + 1,
					perf: 3,
					seq: RATINGS_BATCH + 5 - i
				}))
			)
			.run();
		const first = await run();
		expect(first).toMatchObject({ failedItems: RATINGS_BATCH, nextRunAt: T0 });
		expect(
			db
				.select({ n: sql<number>`count(*)` })
				.from(ratingDirty)
				.get()?.n
		).toBe(5);
		expect(marks().map((m) => m.seq)).toEqual(
			[0, 1, 2, 3, 4].map((i) => RATINGS_BATCH + 5 - i)
		);
		expect(await run()).not.toHaveProperty('nextRunAt');
	});
});
