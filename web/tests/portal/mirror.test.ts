import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	ARENA_FEED_JOB,
	ARENA_LEADERBOARD_JOB,
	PERF_NAMES,
	leaderboardMetaKey
} from '../../src/lib/server/arena/types.ts';
import { PERF_SLUGS } from '../../src/lib/features/ratings/perfs.ts';
import { closeDb, db } from '../../src/lib/server/db/index.ts';
import { migrateDb } from '../../src/lib/server/db/migrate.ts';
import { season, syncJob, trophy } from '../../src/lib/server/db/schema.ts';
import {
	PLAYER_GAMES_PAGE,
	getGamePgn,
	getLeaderboard,
	getMirroredGame,
	getPlayer,
	type PlayerModel
} from '../../src/lib/server/portal/index.ts';
import { lastSuccessKey } from '../../src/lib/server/sync/health.ts';
import { setJson } from '../../src/lib/server/sync/state.ts';
import { load as gameLoad } from '../../src/routes/[[lang=lang]]/(arena)/game/[id]/+page.server.ts';
import { GET as pgnGet } from '../../src/routes/[[lang=lang]]/(arena)/game/[id]/pgn/+server.ts';
import { load as leaderboardLoad } from '../../src/routes/[[lang=lang]]/leaderboard/[perf=perf]/+page.server.ts';
import { load as playerLoad } from '../../src/routes/[[lang=lang]]/players/[name]/+page.server.ts';
import { DAY, T0, insertUser, nameOf, tempDb, type TestDb } from '../standings/world.ts';
import { OPENINGS, addLeaderboard, addMirrorGame, addRating } from './mirror-world.ts';
import { expectJsonSafe } from './helpers.ts';

const NOW = T0 + 30 * DAY;
let t: TestDb;
beforeEach(() => {
	t = tempDb();
	for (let id = 1; id <= 4; id++) insertUser(t.db, id);
});
afterEach(() => t.close());

const found = (name: string, before?: string): PlayerModel => {
	const lookup = getPlayer(t.db, name, { before }, NOW);
	if (lookup.kind !== 'found') throw new Error(`no profile: ${lookup.kind}`);
	return lookup.player;
};

describe('getMirroredGame and its PGN', () => {
	it('replays with portal names, arena ratings and the clocks as mirrored', () => {
		addMirrorGame(t.db, {
			id: 'AbCd1234',
			seq: 1,
			white: 1,
			black: 2,
			endMs: NOW,
			rating: { w: [1500, 8], b: [1520, -8] }
		});
		const replay = getMirroredGame(t.db, 'AbCd1234')!;
		expectJsonSafe(replay);
		expect(replay).toMatchObject({
			perf: 'blitz',
			rated: true,
			white: { name: 'U01', rating: 1500, delta: 8 },
			black: { name: 'U02', rating: 1520, delta: -8 }
		});
		expect(replay.moves).toHaveLength(10);
		expect(replay.clk).toHaveLength(10);
		expect(getMirroredGame(t.db, 'nope')).toBeNull();
		expect(getMirroredGame(t.db, 'ZZZZZZZZ')).toBeNull();
	});

	it('writes PGN with escaped names, SAN and a clock per move, never a user id', () => {
		insertUser(t.db, 9, 'A"b\\c');
		addMirrorGame(t.db, { id: 'AbCd1234', seq: 1, white: 9, black: 2, endMs: NOW });
		const pgn = getGamePgn(t.db, 'AbCd1234', 'https://x.test')!;
		expect(pgn).toContain('[White "A\\"b\\\\c"]');
		expect(pgn).toContain('[Black "U02"]');
		expect(pgn).toContain('[Event "Casual game"]');
		expect(pgn).toContain('1. e4 { [%clk 0:02:59] } e5 { [%clk 0:02:59] } 2. Nf3');
		expect(pgn).not.toContain('"9"');
		expect(getGamePgn(t.db, 'Missing1', 'https://x.test')).toBeNull();
	});

	it('names an erased player as unknown and keeps the result', () => {
		addMirrorGame(t.db, { id: 'AbCd1234', seq: 1, white: 1, black: 77, endMs: NOW });
		expect(getMirroredGame(t.db, 'AbCd1234')!.black.name).toBeNull();
		expect(getGamePgn(t.db, 'AbCd1234', 'https://x.test')).toContain('[Black "?"]');
	});
});

describe('getPlayer', () => {
	it('lists listed games newest first in keyset pages, with outcome and rating change', () => {
		const total = PLAYER_GAMES_PAGE + 5;
		for (let i = 0; i < total; i++) {
			addMirrorGame(t.db, {
				id: `G${String(i).padStart(7, '0')}`,
				seq: i + 1,
				white: i % 2 === 0 ? 1 : 2,
				black: i % 2 === 0 ? 2 : 1,
				endMs: NOW - (total - i) * 60_000,
				result: '1-0',
				rating: { w: [1500 + i, 5], b: [1500 - i, -5] }
			});
		}
		addMirrorGame(t.db, {
			id: 'Aborted1',
			seq: 100,
			white: 1,
			black: 2,
			endMs: NOW,
			status: 'aborted',
			result: '*',
			moves: ''
		});
		const first = found('U01');
		expectJsonSafe(first);
		expect(first.games).toHaveLength(PLAYER_GAMES_PAGE);
		expect(first.games.map((g) => g.id)).not.toContain('Aborted1');
		expect(first.games[0]).toMatchObject({
			id: `G${String(total - 1).padStart(7, '0')}`,
			color: 'w',
			opponent: 'U02',
			outcome: 'win',
			delta: 5,
			ratingAfter: 1500 + total - 1 + 5
		});
		expect(first.games[1]).toMatchObject({ color: 'b', outcome: 'loss', delta: -5 });
		expect(first.paged).toBe(false);
		const second = found('U01', first.nextBefore!);
		expect(second.paged).toBe(true);
		expect(second.games).toHaveLength(5);
		expect(second.nextBefore).toBeNull();
		const ids = [...first.games, ...second.games].map((g) => g.id);
		expect(new Set(ids).size).toBe(total);
		// a malformed cursor is the first page
		expect(found('U01', '1.2;DROP').games[0]!.id).toBe(first.games[0]!.id);
	});

	it('shows ratings per perf and the history of each perf, oldest first', () => {
		addRating(t.db, 1, 3, 1520, 12, NOW);
		addRating(t.db, 1, 2, 1400, 3, NOW);
		addRating(t.db, 1, 99 as never, 1000, 1, NOW);
		for (let i = 0; i < 3; i++) {
			addMirrorGame(t.db, {
				id: `H${String(i).padStart(7, '0')}`,
				seq: i + 1,
				white: 1,
				black: 2,
				endMs: NOW - (3 - i) * DAY,
				rating: { w: [1500 + i * 10, 10], b: [1500, -10] }
			});
		}
		const player = found('U01');
		expect(player.ratings.map((r) => [r.perf, r.rating, r.provisional])).toEqual([
			['bullet', 1400, true],
			['blitz', 1520, false]
		]);
		expect(player.history).toEqual([
			{
				perf: 'blitz',
				points: [
					{ endMs: NOW - 3 * DAY, rating: 1510 },
					{ endMs: NOW - 2 * DAY, rating: 1520 },
					{ endMs: NOW - DAY, rating: 1530 }
				]
			}
		]);
	});

	it('moves another spelling to the canonical name, and hides who has no games or is disabled', () => {
		addMirrorGame(t.db, { id: 'AbCd1234', seq: 1, white: 1, black: 2, endMs: NOW });
		expect(getPlayer(t.db, 'u01', {}, NOW)).toEqual({ kind: 'moved', name: 'U01' });
		expect(getPlayer(t.db, 'U03', {}, NOW)).toEqual({ kind: 'missing' });
		expect(getPlayer(t.db, 'nobody', {}, NOW)).toEqual({ kind: 'missing' });
		t.db.$client.prepare('UPDATE user SET disabled = 1 WHERE id = 2').run();
		expect(getPlayer(t.db, 'U02', {}, NOW)).toEqual({ kind: 'missing' });
		// an aborted game alone is no profile
		addMirrorGame(t.db, {
			id: 'Aborted1',
			seq: 2,
			white: 3,
			black: 4,
			endMs: NOW,
			status: 'aborted',
			result: '*',
			moves: ''
		});
		expect(getPlayer(t.db, 'U03', {}, NOW).kind).toBe('missing');
	});

	it('gives a trophy holder without games a profile', () => {
		t.db
			.insert(season)
			.values({
				id: 's0',
				name: 'Mùa 0',
				status: 'final',
				startsAt: T0 - 100 * DAY,
				endsAt: T0 - 10 * DAY,
				perfs: ['blitz'],
				config: {},
				createdAt: T0 - 100 * DAY
			})
			.run();
		t.db
			.insert(trophy)
			.values({ id: 'tr1', seasonId: 's0', userId: 3, rank: 1, awardedAt: T0 })
			.run();
		const player = found('U03');
		expect(player.trophies).toHaveLength(1);
		expect(player.games).toEqual([]);
	});

	it('flags a stale feed from its job health only when the job runs', () => {
		addMirrorGame(t.db, { id: 'AbCd1234', seq: 1, white: 1, black: 2, endMs: NOW });
		expect(found('U01').mirror).toEqual({ stale: false, lagMs: null });
		t.db
			.insert(syncJob)
			.values({ name: ARENA_FEED_JOB, cadenceMs: 5000, nextRunAt: NOW })
			.run();
		setJson(t.db, lastSuccessKey(ARENA_FEED_JOB), NOW - 60_000, NOW);
		expect(found('U01').mirror).toEqual({ stale: true, lagMs: 60_000 });
		setJson(t.db, lastSuccessKey(ARENA_FEED_JOB), NOW - 5_000, NOW);
		expect(found('U01').mirror.stale).toBe(false);
	});
});

describe('getLeaderboard', () => {
	it('joins portal names, leaves disabled accounts out and carries arena meta', () => {
		addLeaderboard(t.db, 3, [
			{ userId: 2, rating: 1800, games: 40, lastMs: NOW },
			{ userId: 1, rating: 1700, games: 30, lastMs: NOW },
			{ userId: 77, rating: 1600, games: 30, lastMs: NOW }
		]);
		t.db.$client.prepare('UPDATE user SET disabled = 1 WHERE id = 1').run();
		setJson(
			t.db,
			leaderboardMetaKey(3),
			{ updatedMs: NOW - 1000, minGames: 20, maxRd: 75, activeDays: 30 },
			NOW
		);
		const board = getLeaderboard(t.db, 'blitz', NOW);
		expectJsonSafe(board);
		expect(board.rows).toEqual([
			{ rank: 1, name: 'U02', rating: 1800, rd: 50, games: 40, lastMs: NOW }
		]);
		expect(board.meta).toEqual({
			updatedMs: NOW - 1000,
			minGames: 20,
			maxRd: 75,
			activeDays: 30
		});
		expect(getLeaderboard(t.db, 'bullet', NOW)).toMatchObject({ rows: [], meta: null });
	});

	it('is stale once its job misses three runs', () => {
		t.db
			.insert(syncJob)
			.values({ name: ARENA_LEADERBOARD_JOB, cadenceMs: 60_000, nextRunAt: NOW })
			.run();
		expect(getLeaderboard(t.db, 'blitz', NOW).mirror).toEqual({ stale: true, lagMs: null });
	});
});

describe('the perf names the browser and the route matcher use', () => {
	it('are arena perf names in the same order', () => {
		expect(PERF_SLUGS).toEqual(PERF_NAMES);
	});
});

describe('the game, profile and leaderboard loads with no arena configured', () => {
	beforeEach(() => {
		for (const name of [
			'ARENA_API_URL',
			'ARENA_API_KEY_FILE',
			'PUBLIC_ARENA_URL',
			'SYNC_ENABLED'
		]) {
			vi.stubEnv(name, undefined);
		}
		vi.stubEnv('DATABASE_PATH', ':memory:');
		closeDb();
		migrateDb(db());
		for (let id = 1; id <= 2; id++) insertUser(db(), id);
		addMirrorGame(db(), { id: 'AbCd1234', seq: 1, white: 1, black: 2, endMs: NOW });
		addLeaderboard(db(), 3, [{ userId: 1, rating: 1600, games: 25, lastMs: NOW }]);
	});
	afterEach(() => {
		closeDb();
		vi.unstubAllEnvs();
	});

	type Loaded = Record<string, unknown>;
	const event = (params: Record<string, string>, path = '/') => {
		const headers: Record<string, string> = {};
		return {
			params,
			url: new URL(`https://x.test${path}`),
			setHeaders: (h: Record<string, string>) => Object.assign(headers, h),
			headers
		};
	};

	it('replays a mirrored game for a day and leaves a miss to the live page', async () => {
		const hit = event({ id: 'AbCd1234' });
		const data = (await gameLoad(hit as never)) as Loaded;
		expect(data.replay).toMatchObject({ id: 'AbCd1234' });
		expect(hit.headers['cache-control']).toBe('public, s-maxage=86400');
		const miss = event({ id: 'Zzzz9999' });
		expect(await gameLoad(miss as never)).toMatchObject({ replay: null });
		expect(miss.headers['cache-control']).toBeUndefined();
		const pgn = await pgnGet(event({ id: 'AbCd1234' }) as never);
		expect(pgn.headers.get('content-type')).toContain('application/x-chess-pgn');
		expect(pgn.headers.get('content-disposition')).toBe('attachment; filename="AbCd1234.pgn"');
		expect(await pgn.text()).toContain('[%clk');
	});

	it('serves a profile, a leaderboard and a canonical redirect', async () => {
		expect(
			((await playerLoad(event({ name: nameOf(1) }) as never)) as Loaded).player
		).toMatchObject({ name: 'U01' });
		const thrown = (run: () => unknown): unknown => {
			try {
				run();
			} catch (error) {
				return error;
			}
			throw new Error('the load did not throw');
		};
		expect(
			thrown(() =>
				playerLoad(event({ name: 'u01', lang: 'en' }, '/en/players/u01?before=x') as never)
			)
		).toMatchObject({ status: 301, location: '/en/players/U01?before=x' });
		expect(thrown(() => playerLoad(event({ name: 'nobody' }) as never))).toMatchObject({
			status: 404
		});
		const board = ((await leaderboardLoad(event({ perf: 'blitz' }) as never)) as Loaded)
			.board as { rows: unknown[] };
		expect(board.rows).toHaveLength(1);
	});
});

it('keeps opening fixtures legal', async () => {
	const { replay } = await import('../../src/lib/arena-client/chess.ts');
	for (const moves of OPENINGS) expect(replay(moves.split(' ')).ok).toBe(true);
});
