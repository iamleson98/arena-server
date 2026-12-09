import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { asc, eq } from 'drizzle-orm';
import { FEED_HEAD_KEY, FEED_SEQ_KEY } from '../../src/lib/server/arena/types.ts';
import type { Db } from '../../src/lib/server/db/connection.ts';
import {
	feedReject,
	game,
	gameSide,
	ratingDirty,
	syncState
} from '../../src/lib/server/db/schema.ts';
import { logger } from '../../src/lib/server/http/logger.ts';
import type { FeedItem } from '../../src/lib/server/arena/client.ts';
import { parseArenaGame } from '../../src/lib/server/arena/schemas.ts';
import {
	createArenaFeedJob,
	FEED_CHUNK,
	FEED_MAX_PAGES,
	planPage
} from '../../src/lib/server/sync/jobs/arena-feed.ts';
import { getState, setState } from '../../src/lib/server/sync/state.ts';
import { apiError, feedPage, gameJson, json, unrated } from '../arena/fixtures.ts';
import { FakeArena, jobContext, T0, testDb, useFakeClock } from './arena-world.ts';

let db: Db;
let arena: FakeArena;
const job = () => createArenaFeedJob(() => arena.client);
const run = () => job().run(jobContext(db));
const cursor = () => getState(db, FEED_SEQ_KEY);
const head = () => getState(db, FEED_HEAD_KEY);
const count = (table: typeof game | typeof gameSide | typeof feedReject | typeof ratingDirty) =>
	db.select().from(table).all().length;
/** Every row of the mirror, for "a replay changes nothing". */
const snapshot = () => ({
	games: db.select().from(game).orderBy(asc(game.seq)).all(),
	sides: db.select().from(gameSide).all(),
	dirty: db.select().from(ratingDirty).all(),
	rejects: db.select().from(feedReject).all()
});
const games = (from: number, to: number) =>
	Array.from({ length: to - from + 1 }, (_, i) => gameJson(from + i));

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

describe('arena_feed', () => {
	it('backfills from seq 0 in pages of 200 and stops on a short page', async () => {
		arena.games = games(1, 450);
		const result = await run();
		expect(result).toEqual({ items: 450, failedItems: 0, pausedMs: 0 });
		expect(arena.feedCalls().map((c) => c.query)).toEqual([
			{ after_seq: '0', limit: '200', moves: '1' },
			{ after_seq: '200', limit: '200', moves: '1' },
			{ after_seq: '400', limit: '200', moves: '1' }
		]);
		expect([cursor(), head()]).toEqual(['450', 'g0000450']);
		expect([count(game), count(gameSide)]).toEqual([450, 900]);
	});

	it('writes both sides, the rating history point and the refresh marks', async () => {
		arena.games = [
			gameJson(1),
			gameJson(2, { st: 'aborted', res: '*', plies: 0, moves: '', clk: [], rating: unrated }),
			gameJson(3, { w: '2', b: '1', perf: 9, perf_name: null })
		];
		await run();
		const row = db.select().from(game).where(eq(game.id, 'g0000001')).get();
		expect(row).toMatchObject({
			whiteId: 1,
			blackId: 2,
			initCs: 18_000,
			ratingState: 'applied',
			wBefore: 1500,
			wDelta: -90,
			bBefore: 1500,
			bDelta: 90,
			moves: 'f2f3 e7e5 g2g4 d8h4',
			clk: [17_900, 17_800, 17_700, 17_600],
			mirroredAt: T0
		});
		const sides = db
			.select()
			.from(gameSide)
			.orderBy(asc(gameSide.gameId), asc(gameSide.color))
			.all();
		expect(
			sides.map((s) => [s.gameId, s.userId, s.color, s.opponentId, s.listed, s.ratingAfter])
		).toEqual([
			['g0000001', 2, 'b', 1, true, 1590],
			['g0000001', 1, 'w', 2, true, 1410],
			['g0000002', 2, 'b', 1, false, null],
			['g0000002', 1, 'w', 2, false, null],
			['g0000003', 1, 'b', 2, true, 1590],
			['g0000003', 2, 'w', 1, true, 1410]
		]);
		// unrated games and perfs this portal does not know leave no mark
		expect(db.select().from(ratingDirty).orderBy(asc(ratingDirty.userId)).all()).toEqual([
			{ userId: 1, perf: 3, seq: 1 },
			{ userId: 2, perf: 3, seq: 1 }
		]);
	});

	it('keeps a refresh mark at the newest seq', async () => {
		arena.games = games(1, 3);
		await run();
		expect(db.select({ seq: ratingDirty.seq }).from(ratingDirty).all()).toEqual([
			{ seq: 3 },
			{ seq: 3 }
		]);
	});

	it('runs again at once after a run that ended on a full page', async () => {
		arena.games = games(1, FEED_MAX_PAGES * 200 + 30);
		const first = await run();
		expect(first).toMatchObject({ items: FEED_MAX_PAGES * 200, nextRunAt: T0 });
		expect(arena.feedCalls()).toHaveLength(FEED_MAX_PAGES);
		const second = await run();
		expect(second).toEqual({ items: 30, failedItems: 0, pausedMs: 0 });
		expect(cursor()).toBe(String(FEED_MAX_PAGES * 200 + 30));
	});

	it('checks the fence, then reports an empty page as an idle check', async () => {
		arena.games = games(1, 3);
		await run();
		arena.calls.length = 0;
		expect(await run()).toEqual({ items: 0, skipped: true, pausedMs: 0 });
		expect(arena.feedCalls().map((c) => c.query)).toEqual([
			{ after_seq: '2', limit: '1', moves: '1' },
			{ after_seq: '3', limit: '200', moves: '1' }
		]);
		expect(cursor()).toBe('3');
	});

	it('rejects a malformed item, counts it and still advances past it', async () => {
		arena.games = [gameJson(1), { ...gameJson(2), plies: 7 }, { seq: 3, id: 'bad id', w: 1 }];
		const result = await run();
		expect(result).toMatchObject({ items: 1, failedItems: 2 });
		expect(db.select().from(feedReject).all()).toEqual([
			{
				id: 1,
				seq: 2,
				gameId: 'g0000002',
				reason: 'moves, clocks and plies disagree',
				at: T0
			},
			{ id: 2, seq: 3, gameId: null, reason: expect.stringMatching(/^id: /), at: T0 }
		]);
		expect([cursor(), head()]).toEqual(['3', '']);
		// the fence holds on a head without a valid id
		arena.games.push(gameJson(4));
		expect(await run()).toMatchObject({ items: 1 });
		expect(cursor()).toBe('4');
	});

	it('replays a page after a crash without changing anything', async () => {
		arena.games = games(1, 250);
		await run();
		const before = snapshot();
		// a crash between the commit of page 1 and the cursor write cannot happen (one
		// transaction), but a restored portal backup can hold the games with an older cursor
		setState(db, FEED_SEQ_KEY, '0', T0);
		setState(db, FEED_HEAD_KEY, '', T0);
		const result = await run();
		expect(result).toEqual({ items: 0, failedItems: 0, pausedMs: 0 });
		expect(snapshot()).toEqual(before);
		expect([cursor(), head()]).toEqual(['250', 'g0000250']);
	});

	it('counts a game id already mirrored at another seq as a conflict', async () => {
		arena.games = games(1, 2);
		await run();
		arena.games.push({ ...gameJson(3), id: 'g0000001' });
		expect(await run()).toMatchObject({ items: 0, failedItems: 1 });
		expect(db.select().from(feedReject).get()).toMatchObject({
			seq: 3,
			gameId: 'g0000001',
			reason: 'game already mirrored at seq 1'
		});
		expect(cursor()).toBe('3');
	});

	it('fails on a fence mismatch after an arena restore and keeps the cursor', async () => {
		arena.games = games(1, 5);
		await run();
		// restored from an older backup: seq 5 now names another game, then new games follow
		arena.games = [...games(1, 4), { ...gameJson(5), id: 'restored' }, ...games(6, 8)];
		await expect(run()).rejects.toThrow(/fence mismatch at seq 5/);
		// rewound further: seq 5 does not exist at all
		arena.games = games(1, 3);
		await expect(run()).rejects.toThrow(/fence mismatch/);
		expect([cursor(), head(), String(count(game))]).toEqual(['5', 'g0000005', '5']);
		expect(arena.feedCalls().filter((c) => c.query.limit === '200')).toHaveLength(1);
	});

	it('refuses a whole page that moves the cursor back or lies outside it', async () => {
		arena.games = games(1, 2);
		await run();
		const refuse = async (page: unknown, pattern: RegExp) => {
			arena.override = (call) => (call.query.limit === '200' ? json(200, page) : undefined);
			await expect(run()).rejects.toThrow(pattern);
			expect([cursor(), String(count(game))]).toEqual(['2', '2']);
		};
		await refuse(feedPage([gameJson(3)], 1), /does not pass the cursor/);
		await refuse(feedPage([gameJson(3), gameJson(9)], 4), /item seq 9 outside \(2, 4\]/);
		await refuse(feedPage([gameJson(2), gameJson(3)], 3), /item seq 2 outside/);
		await refuse(feedPage([gameJson(3)], 4), /no item at next_seq 4/);
		await refuse(feedPage([gameJson(4), gameJson(3)], 4), /item seq 3 out of order/);
		await refuse(feedPage([], 7), /empty page moves next_seq to 7/);
	});

	it('writes a page in chunks that each end on an item with a readable seq', () => {
		const ok = (seq: number): FeedItem => {
			const parsed = parseArenaGame(gameJson(seq));
			if (!parsed.ok) throw new Error(parsed.reason);
			return { ok: true, game: parsed.value };
		};
		const bad = (seq: number | null): FeedItem => ({ ok: false, id: null, seq, reason: 'x' });
		const items: FeedItem[] = [];
		for (let seq = 1; seq <= 120; seq++)
			items.push(seq === FEED_CHUNK ? bad(null) : seq === 101 ? bad(101) : ok(seq));
		const chunks = planPage(items, 0, 120);
		expect(chunks.map((c) => [c.items.length, c.endSeq, c.head])).toEqual([
			[FEED_CHUNK + 1, FEED_CHUNK + 1, 'g0000051'],
			[FEED_CHUNK, 101, ''],
			[19, 120, 'g0000120']
		]);
	});

	it('resumes after a crash between the chunks of a page', async () => {
		arena.games = games(1, 120);
		const transaction = db.transaction.bind(db);
		let calls = 0;
		db.transaction = ((work: Parameters<Db['transaction']>[0]) => {
			if (++calls === 2) throw new Error('crash');
			return transaction(work);
		}) as Db['transaction'];
		await expect(run()).rejects.toThrow('crash');
		expect([cursor(), head(), count(game)]).toEqual([
			String(FEED_CHUNK),
			`g${String(FEED_CHUNK).padStart(7, '0')}`,
			FEED_CHUNK
		]);
		db.transaction = transaction;
		arena.calls.length = 0;
		expect(await run()).toEqual({ items: 120 - FEED_CHUNK, failedItems: 0, pausedMs: 0 });
		// the fence passes on the chunk's head, then the feed continues right after it
		expect(arena.feedCalls().map((c) => c.query.after_seq)).toEqual([
			String(FEED_CHUNK - 1),
			String(FEED_CHUNK)
		]);
		expect([cursor(), count(game), count(gameSide), count(feedReject)]).toEqual([
			'120',
			120,
			240,
			0
		]);
		expect(db.select({ seq: ratingDirty.seq }).from(ratingDirty).all()).toEqual([
			{ seq: 120 },
			{ seq: 120 }
		]);
	});

	it('moves to next_seq past a last item whose seq cannot be read', async () => {
		const junk = { id: 7, seq: 'two' };
		arena.override = (call) =>
			call.query.after_seq === '0'
				? json(200, feedPage([gameJson(1), junk], 2))
				: call.query.after_seq === '1'
					? json(200, feedPage([junk], 2))
					: json(200, feedPage([], 2));
		expect(await run()).toEqual({ items: 1, failedItems: 1, pausedMs: 0 });
		expect([cursor(), head()]).toEqual(['2', '']);
		expect(db.select().from(feedReject).get()).toMatchObject({ seq: null, gameId: null });
		// the fence accepts the unreadable item as the head; nothing new after it
		expect(await run()).toEqual({ items: 0, skipped: true, pausedMs: 0 });
	});

	it('rejects only the game a constraint refuses, keeping the rest of its chunk', async () => {
		db.$client.exec(
			`CREATE TRIGGER refuse_g2 BEFORE INSERT ON game_side WHEN NEW.game_id = 'g0000002'
			 BEGIN SELECT RAISE(ABORT, 'forced'); END`
		);
		arena.games = games(1, 3);
		expect(await run()).toEqual({ items: 2, failedItems: 1, pausedMs: 0 });
		expect(db.select().from(feedReject).get()).toMatchObject({
			seq: 2,
			gameId: 'g0000002',
			reason: expect.stringMatching(/^write refused: SQLITE_CONSTRAINT/)
		});
		// the savepoint rolled back the game row written before its sides
		expect(db.select({ id: game.id }).from(game).all()).toEqual([
			{ id: 'g0000001' },
			{ id: 'g0000003' }
		]);
		expect([cursor(), String(count(gameSide))]).toEqual(['3', '4']);
	});

	it('writes nothing when the cursor moved under the run', async () => {
		arena.games = games(1, 3);
		arena.override = () => {
			db.update(syncState).set({ value: '1' }).where(eq(syncState.key, FEED_SEQ_KEY)).run();
			return undefined;
		};
		await expect(run()).rejects.toThrow(/cursor moved/);
		expect([cursor(), String(count(game)), String(count(gameSide))]).toEqual(['1', '0', '0']);
	});

	it('fails the run on an arena error and leaves the mirror as it was', async () => {
		arena.games = games(1, 2);
		arena.override = () => apiError(401, 'unauthorized');
		await expect(run()).rejects.toThrow('arena /api/v1/feed: 401 unauthorized');
		expect(count(game)).toBe(0);
	});
});
