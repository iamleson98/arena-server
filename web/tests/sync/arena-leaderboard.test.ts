import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { asc, eq } from 'drizzle-orm';
import {
	leaderboardMetaKey,
	PERF_CODES,
	PERFS,
	type PerfCode
} from '../../src/lib/server/arena/types.ts';
import type { Db } from '../../src/lib/server/db/connection.ts';
import { leaderboardEntry } from '../../src/lib/server/db/schema.ts';
import { logger } from '../../src/lib/server/http/logger.ts';
import {
	createArenaLeaderboardJob,
	LEADERBOARD_LIMIT
} from '../../src/lib/server/sync/jobs/arena-leaderboard.ts';
import { getJson } from '../../src/lib/server/sync/state.ts';
import { apiError } from '../arena/fixtures.ts';
import { FakeArena, jobContext, testDb, useFakeClock } from './arena-world.ts';

let db: Db;
let arena: FakeArena;
const run = () => createArenaLeaderboardJob(() => arena.client).run(jobContext(db));
const rows = (perf: PerfCode) =>
	db
		.select({
			rank: leaderboardEntry.rank,
			user: leaderboardEntry.userId,
			r: leaderboardEntry.rating
		})
		.from(leaderboardEntry)
		.where(eq(leaderboardEntry.perf, perf))
		.orderBy(asc(leaderboardEntry.rank))
		.all();

const board = (perf: PerfCode, users: number[], updatedMs = 1000) => ({
	perf: PERFS[perf],
	updated_ms: updatedMs,
	min_games: 20,
	max_rd: 100,
	active_days: 30,
	players: users.map((u, i) => ({
		rank: i + 1,
		u: String(u),
		name: `arena-name-${u}`,
		r: 2000 - i,
		rd: 50,
		games: 30,
		last_ms: 5
	}))
});

beforeEach(() => {
	useFakeClock();
	vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
	db = testDb();
	arena = new FakeArena({ retries: 0 });
	for (const perf of PERF_CODES) arena.boards.set(String(perf), board(perf, []));
});
afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
	db.$client.close();
});

describe('arena_leaderboard', () => {
	it('asks for every perf and replaces its rows and meta', async () => {
		arena.boards.set('3', board(3, [7, 8, 9]));
		expect(await run()).toEqual({ items: 3, failedItems: 0, pausedMs: 0 });
		expect(arena.calls.map((c) => [c.path, c.query.limit])).toEqual(
			PERF_CODES.map((perf) => [`/api/v1/leaderboard/${perf}`, String(LEADERBOARD_LIMIT)])
		);
		expect(rows(3)).toEqual([
			{ rank: 1, user: 7, r: 2000 },
			{ rank: 2, user: 8, r: 1999 },
			{ rank: 3, user: 9, r: 1998 }
		]);
		expect(getJson(db, leaderboardMetaKey(3))).toEqual({
			updatedMs: 1000,
			minGames: 20,
			maxRd: 100,
			activeDays: 30
		});
		arena.boards.set('3', board(3, [9], 2000));
		await run();
		expect(rows(3)).toEqual([{ rank: 1, user: 9, r: 2000 }]);
		expect(getJson(db, leaderboardMetaKey(3))).toMatchObject({ updatedMs: 2000 });
	});

	it('keeps the previous rows of a perf arena cannot answer now', async () => {
		arena.boards.set('3', board(3, [7, 8]));
		arena.boards.set('4', board(4, [5]));
		await run();
		arena.boards.set('4', board(4, [6], 2000));
		arena.override = (call) => (call.path.endsWith('/3') ? apiError(503, 'busy') : undefined);
		expect(await run()).toMatchObject({ items: 1, failedItems: 1 });
		expect(rows(3).map((r) => r.user)).toEqual([7, 8]);
		expect(getJson(db, leaderboardMetaKey(3))).toMatchObject({ updatedMs: 1000 });
		expect(rows(4).map((r) => r.user)).toEqual([6]);
	});

	it('counts bad rows and keeps a board that answers for another perf', async () => {
		const withBad = board(3, [7, 8]);
		withBad.players.push({ ...withBad.players[0], rank: 3, u: 'nobody' });
		arena.boards.set('3', withBad);
		arena.boards.set('5', board(4, [1]));
		expect(await run()).toMatchObject({ items: 2, failedItems: 2 });
		expect(rows(5)).toEqual([]);
		expect(getJson(db, leaderboardMetaKey(5))).toBeUndefined();
	});

	it('fails the run when arena refuses the key', async () => {
		arena.override = () => apiError(401, 'unauthorized');
		await expect(run()).rejects.toThrow('401 unauthorized');
	});
});
