import { describe, expect, it } from 'vitest';
import { ArenaProtocolError } from '../../src/lib/server/arena/errors.ts';
import { parseArenaGame } from '../../src/lib/server/arena/schemas.ts';
import { apiError, fakeClient, feedPage, gameJson, json, unrated } from './fixtures.ts';

const reasonOf = (item: unknown) => {
	const parsed = parseArenaGame(item);
	return parsed.ok ? 'ok' : parsed.reason;
};

describe('arena game schema', () => {
	it('parses an applied game with numeric user ids', () => {
		const parsed = parseArenaGame(gameJson(5));
		expect(parsed).toEqual({
			ok: true,
			value: expect.objectContaining({
				id: 'g0000005',
				w: 1,
				b: 2,
				seq: 5,
				rating: {
					state: 'applied',
					w: { before: 1500, rd: 500, delta: -90 },
					b: { before: 1500, rd: 500, delta: 90 }
				}
			})
		});
	});

	it('accepts unrated and failed games whose sides are null, as arena sends them', () => {
		const literal = JSON.parse(
			'{"id":"0000000b","w":"3","b":"4","init":6000,"inc":0,"rated":false,"perf":2,' +
				'"perf_name":"bullet","src":0,"start_ms":10,"end_ms":20,"st":"aborted","res":"*",' +
				'"plies":0,"seq":9,"rating":{"state":"unrated","w":null,"b":null},"moves":"","clk":[]}'
		) as unknown;
		expect(parseArenaGame(literal)).toMatchObject({
			ok: true,
			value: { rating: { state: 'unrated' }, plies: 0, moves: '' }
		});
		const failed = gameJson(1, { rating: { state: 'failed', w: null, b: null } });
		expect(parseArenaGame(failed)).toMatchObject({
			ok: true,
			value: { rating: { state: 'failed' } }
		});
	});

	it('ignores unknown fields and keeps an unknown perf code', () => {
		const parsed = parseArenaGame(gameJson(1, { perf: 9, perf_name: null, extra: { x: 1 } }));
		expect(parsed.ok && parsed.value).toMatchObject({ perf: 9, perf_name: null });
		expect(parsed.ok && 'extra' in parsed.value).toBe(false);
	});

	it('rejects games whose moves, clocks and plies disagree', () => {
		expect(reasonOf(gameJson(1, { plies: 3 }))).toMatch(/disagree/);
		expect(reasonOf(gameJson(1, { clk: [1, 2, 3] }))).toMatch(/disagree/);
		expect(reasonOf(gameJson(1, { moves: 'f2f3 e7e5 g2g4 d8h4 ' }))).toMatch(/^moves/);
		expect(reasonOf(gameJson(1, { moves: 'f2f3  e7e5 g2g4 d8h4' }))).toMatch(/^moves/);
		expect(reasonOf(gameJson(1, { moves: 'F2F3 e7e5 g2g4 d8h4' }))).toMatch(/^moves/);
		expect(reasonOf(gameJson(1, { plies: 1, moves: 'e7e8k', clk: [1] }))).toMatch(/^moves/);
		expect(reasonOf(gameJson(1, { plies: 1, moves: 'e7e8q', clk: [1] }))).toBe('ok');
	});

	it('rejects bad ids, unknown statuses and an applied rating without both sides', () => {
		for (const w of ['0', '01', '-1', '9007199254740992', 7]) {
			expect(reasonOf(gameJson(1, { w })), String(w)).toMatch(/^w/);
		}
		expect(reasonOf(gameJson(1, { w: '9007199254740991' }))).toBe('ok');
		expect(reasonOf(gameJson(1, { b: '1' }))).toMatch(/same user/);
		expect(reasonOf(gameJson(1, { id: 'short' }))).toMatch(/^id/);
		expect(reasonOf(gameJson(1, { st: 'exploded' }))).toMatch(/^st/);
		expect(reasonOf(gameJson(1, { res: '2-0' }))).toMatch(/^res/);
		expect(reasonOf(gameJson(1, { seq: 0 }))).toMatch(/^seq/);
		expect(reasonOf(gameJson(1, { rating: { state: 'applied', w: null, b: null } }))).toMatch(
			/^rating/
		);
		expect(reasonOf(gameJson(1, { rating: { state: 'pending' } }))).toMatch(/^rating/);
	});
});

describe('arena client', () => {
	it('asks the feed for moves and keeps what it can read of a bad item', async () => {
		const { client, calls } = fakeClient(() =>
			json(200, feedPage([gameJson(1), { ...gameJson(2), plies: 9 }, 'junk'], 2))
		);
		const page = await client.feed(0, 200);
		expect(calls[0]).toMatchObject({
			path: '/api/v1/feed',
			query: { after_seq: '0', limit: '200', moves: '1' }
		});
		expect(page.nextSeq).toBe(2);
		expect(page.items[0]).toMatchObject({ ok: true, game: { id: 'g0000001' } });
		expect(page.items[1]).toMatchObject({ ok: false, id: 'g0000002', seq: 2 });
		expect(page.items[2]).toMatchObject({ ok: false, id: null, seq: null });
	});

	it('refuses a feed answer that is not a page', async () => {
		const many = Array.from({ length: 201 }, (_, i) => gameJson(i + 1));
		const { client } = fakeClient(() => json(200, feedPage(many, 201)));
		await expect(client.feed(0, 200)).rejects.toBeInstanceOf(ArenaProtocolError);
	});

	it('reads a rating, null for 404, and refuses an answer for someone else', async () => {
		const row = {
			user: '7',
			perf: 3,
			perf_name: 'blitz',
			rating: 1612,
			rd: 80,
			provisional: false,
			games: 31,
			last_ms: 99
		};
		const { client, calls } = fakeClient((call) =>
			call.path.includes('/users/7/')
				? json(200, row)
				: call.path.includes('/users/8/')
					? apiError(404, 'not-found')
					: json(200, row)
		);
		await expect(client.rating(7, 3)).resolves.toMatchObject({ user: 7, rating: 1612 });
		expect(calls[0].path).toBe('/api/v1/users/7/rating/3');
		await expect(client.rating(8, 3)).resolves.toBeNull();
		await expect(client.rating(9, 3)).rejects.toBeInstanceOf(ArenaProtocolError);
	});

	it('keeps valid leaderboard rows and counts the others', async () => {
		const row = (rank: number, u: string) => ({
			rank,
			u,
			name: 'ignored',
			r: 2000 - rank,
			rd: 60,
			games: 40,
			last_ms: 5
		});
		const board = {
			perf: 'blitz',
			updated_ms: 1234,
			min_games: 20,
			max_rd: 100,
			active_days: 30,
			players: [row(1, '5'), row(2, 'x'), row(1, '6'), row(3, '7')]
		};
		const { client, calls } = fakeClient((call) =>
			call.path.endsWith('/3') ? json(200, board) : json(200, { ...board, perf: 'blitz' })
		);
		const result = await client.leaderboard(3, 100);
		expect(calls[0]).toMatchObject({ path: '/api/v1/leaderboard/3', query: { limit: '100' } });
		expect(result).toMatchObject({ updatedMs: 1234, minGames: 20, invalid: 2 });
		expect(result.rows.map((r) => [r.rank, r.u])).toEqual([
			[1, 5],
			[3, 7]
		]);
		await expect(client.leaderboard(4, 100)).rejects.toBeInstanceOf(ArenaProtocolError);
	});

	it('fetches one game and refuses an id that is not one', async () => {
		const { client, calls } = fakeClient(() => json(200, gameJson(4, { rating: unrated })));
		await expect(client.game('g0000004')).resolves.toMatchObject({ seq: 4 });
		await expect(client.game('../feed')).rejects.toBeInstanceOf(RangeError);
		expect(calls).toHaveLength(1);
	});
});
