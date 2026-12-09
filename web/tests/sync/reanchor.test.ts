import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { asc, eq } from 'drizzle-orm';
import { FEED_HEAD_KEY, FEED_SEQ_KEY } from '../../src/lib/server/arena/types.ts';
import type { Db } from '../../src/lib/server/db/connection.ts';
import {
	auditLog,
	feedReject,
	game,
	gameSide,
	ratingDirty,
	syncState
} from '../../src/lib/server/db/schema.ts';
import { logger } from '../../src/lib/server/http/logger.ts';
import { createArenaFeedJob } from '../../src/lib/server/sync/jobs/arena-feed.ts';
import { reanchorFeed } from '../../src/lib/server/sync/reanchor.ts';
import { getState } from '../../src/lib/server/sync/state.ts';
import { gameJson } from '../arena/fixtures.ts';
import { FakeArena, jobContext, T0, testDb, useFakeClock } from './arena-world.ts';

let db: Db;
let arena: FakeArena;
const feed = () => createArenaFeedJob(() => arena.client).run(jobContext(db));
const reanchor = () => reanchorFeed(db, arena.client, 'admin:1', T0 + 5);
const cursor = () => getState(db, FEED_SEQ_KEY);
const head = () => getState(db, FEED_HEAD_KEY);
const ids = () =>
	db
		.select({ id: game.id })
		.from(game)
		.orderBy(asc(game.seq))
		.all()
		.map((r) => r.id);
const games = (from: number, to: number, prefix = 'g') =>
	Array.from({ length: to - from + 1 }, (_, i) => {
		const seq = from + i;
		return gameJson(seq, { id: `${prefix}${String(seq).padStart(7, '0')}` });
	});

beforeEach(() => {
	useFakeClock();
	vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
	vi.spyOn(logger, 'error').mockImplementation(() => undefined);
	db = testDb();
	arena = new FakeArena();
});
afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
	db.$client.close();
});

describe('re-anchoring the feed after an arena restore', () => {
	it('drops the games arena lost, then the feed takes the new games at the reused seqs', async () => {
		arena.games = games(1, 30);
		await feed();
		// arena restored from a backup taken at seq 18, then seven new games were played
		arena.games = [...games(1, 18), ...games(19, 25, 'n')];
		await expect(feed()).rejects.toThrow(/fence mismatch at seq 30/);

		const result = await reanchor();
		expect(result).toMatchObject({ from: 30, to: 18, remarked: 2 });
		expect(result.droppedGames).toEqual(games(19, 30).map((g) => g.id));
		// a binary search over 30 mirrored games
		expect(result.lookups).toBeLessThanOrEqual(5);
		expect(arena.gameCalls()).toHaveLength(result.lookups);
		expect([cursor(), head()]).toEqual(['18', 'g0000018']);
		expect(db.select().from(gameSide).all()).toHaveLength(36);
		expect(
			db
				.select()
				.from(ratingDirty)
				.all()
				.every((m) => m.seq <= 18)
		).toBe(true);
		expect(db.select().from(ratingDirty).all()).toHaveLength(2);
		const entry = db
			.select()
			.from(auditLog)
			.where(eq(auditLog.action, 'arena.feed_reanchor'))
			.get();
		expect(entry).toMatchObject({
			actor: 'admin:1',
			target: 'arena_feed',
			payload: { from: 30, to: 18, droppedGames: 12, remarked: 2 }
		});

		expect(await feed()).toEqual({ items: 7, failedItems: 0, pausedMs: 0 });
		expect(ids()).toEqual([...games(1, 18), ...games(19, 25, 'n')].map((g) => g.id));
		expect(db.select().from(feedReject).all()).toEqual([]);
		expect([cursor(), head()]).toEqual(['25', 'n0000025']);
		expect(db.select({ seq: ratingDirty.seq }).from(ratingDirty).all()).toEqual([
			{ seq: 25 },
			{ seq: 25 }
		]);
	});

	it('goes back to the start when arena serves none of the mirrored games', async () => {
		arena.games = games(1, 4);
		await feed();
		arena.games = games(1, 2, 'n');
		const result = await reanchor();
		expect(result).toMatchObject({ from: 4, to: 0, remarked: 2 });
		expect([cursor(), head(), ids().length]).toEqual(['0', '', 0]);
		expect(await feed()).toMatchObject({ items: 2 });
		expect(ids()).toEqual(['n0000001', 'n0000002']);
	});

	it('changes nothing when arena still serves every mirrored game', async () => {
		arena.games = games(1, 6);
		await feed();
		const result = await reanchor();
		expect(result).toMatchObject({ from: 6, to: 6, droppedGames: [], remarked: 0 });
		expect([cursor(), head(), ids().length]).toEqual(['6', 'g0000006', 6]);
	});

	it('changes nothing when the cursor moved during the search', async () => {
		arena.games = games(1, 8);
		await feed();
		arena.games = games(1, 3);
		arena.override = () => {
			db.update(syncState).set({ value: '9' }).where(eq(syncState.key, FEED_SEQ_KEY)).run();
			return undefined;
		};
		await expect(reanchor()).rejects.toThrow(/cursor moved/);
		expect(ids()).toHaveLength(8);
		expect(db.select().from(auditLog).all()).toEqual([]);
	});
});
