import { afterEach, beforeAll, afterAll, beforeEach, describe, expect, it } from 'vitest';
import { LichessClient } from '../../src/lib/server/lichess/client.ts';
import { Lane } from '../../src/lib/server/lichess/lane.ts';
import { TEAM_ID } from '../mock-lichess/fixtures.ts';
import { startMockLichess, type MockLichess } from '../mock-lichess/server.ts';

let mock: MockLichess;
let lane: Lane;
let client: LichessClient;
const options = { priority: 'live' } as const;

beforeAll(async () => {
	mock = await startMockLichess();
});
afterAll(() => mock.close());
beforeEach(() => {
	mock.reset();
	lane = new Lane({
		userAgent: 'arena-tests (tests@example.org)',
		baseUrl: mock.url,
		minGapMs: 0,
		retryBaseMs: 1,
		allowInsecure: true,
		organizerToken: async () => 'organizer-secret'
	});
	client = new LichessClient(lane);
});
afterEach(() => lane.close());

describe('LichessClient against the mock', () => {
	it('streams the team roster', async () => {
		const ids: string[] = [];
		const stats = await client.teamMembers(TEAM_ID, (m) => void ids.push(m.id), options);
		expect(ids).toEqual(['alice', 'bob', 'carol', 'dave', 'eve']);
		expect(stats).toEqual({ ok: 5, bad: 0 });
		expect(mock.requests[0]).toMatchObject({
			path: `/api/team/${TEAM_ID}/users`,
			userAgent: 'arena-tests (tests@example.org)'
		});
	});

	it('lists join requests and accepts or declines them with the organizer token only', async () => {
		const pending = await client.teamRequests(TEAM_ID, { priority: 'organizer' });
		expect(pending.map((r) => r.request.userId)).toEqual(['frank']);
		expect(await client.acceptRequest(TEAM_ID, 'frank', { priority: 'organizer' })).toBe(true);
		expect(await client.declineRequest(TEAM_ID, 'nobody', { priority: 'organizer' })).toBe(
			true
		);
		expect(mock.requests.map((r) => r.authorization)).toEqual(
			Array(3).fill('Bearer organizer-secret')
		);
		expect(mock.requests.map((r) => r.method)).toEqual(['GET', 'POST', 'POST']);
	});

	it('streams the team arena and swiss lists', async () => {
		const arenas: string[] = [];
		const swisses: string[] = [];
		await client.teamArenas(TEAM_ID, (a) => void arenas.push(a.id), options);
		await client.teamSwiss(TEAM_ID, (s) => void swisses.push(s.id), options);
		expect(arenas).toEqual(['fin00001', 'run00001', 'man00001']);
		expect(swisses).toEqual(['swiss001']);
	});

	it('filters the arena and swiss lists by creator and asks for the sheet only when told to', async () => {
		const own: string[] = [];
		await client.teamArenas(TEAM_ID, (a) => void own.push(a.id), {
			...options,
			createdBy: 'arena-organizer'
		});
		await client.teamSwiss(TEAM_ID, () => undefined, {
			...options,
			createdBy: 'arena-organizer'
		});
		expect(own).toEqual(['fin00001', 'run00001']);
		expect(mock.requests.map((r) => r.query.createdBy)).toEqual([
			'arena-organizer',
			'arena-organizer'
		]);
		const lines: (number | undefined)[] = [];
		await client.arenaResults(
			'fin00001',
			(l) => void lines.push(l.sheet?.scores.length),
			options
		);
		await client.arenaResults('fin00001', (l) => void lines.push(l.sheet?.scores.length), {
			...options,
			sheet: true
		});
		expect(lines).toEqual([undefined, undefined, undefined, undefined, 5, 4, 3, 2]);
		expect(mock.requests.at(-1)?.query.sheet).toBe('true');
	});

	it('filters the games export by player', async () => {
		const ids: string[] = [];
		await client.tournamentGames('arena', 'fin00001', (g) => void ids.push(g.id), {
			...options,
			player: 'alice'
		});
		expect(ids).toEqual(['g0000001']);
		expect(mock.requests.at(-1)?.query.player).toBe('alice');
	});

	it('reads tournament details, results and games', async () => {
		const detail = await client.arena('run00001', options);
		expect(detail).toMatchObject({ nbPlayers: 3, isFinished: false });
		expect(detail.standing?.players).toHaveLength(3);
		expect((await client.swiss('swiss001', options)).status).toBe('finished');
		const arena: number[] = [];
		await client.arenaResults('fin00001', (l) => void arena.push(l.rank), {
			...options,
			nb: 2
		});
		expect(arena).toEqual([1, 2]);
		const swiss: boolean[] = [];
		await client.swissResults('swiss001', (l) => void swiss.push(l.absent === true), options);
		expect(swiss).toEqual([false, false, true]);
		const games: string[] = [];
		await client.tournamentGames('arena', 'fin00001', (g) => void games.push(g.id), options);
		await client.tournamentGames('swiss', 'swiss001', (g) => void games.push(g.id), options);
		expect(games).toEqual(['g0000001', 'g0000002', 'g0000003', 's0000001']);
	});

	it('posts ids as text/plain, at most 300 per call', async () => {
		const { users, bad } = await client.users(['alice', 'bob', 'ghost'], options);
		expect(users.map((u) => u.id)).toEqual(['alice', 'bob']);
		expect(bad).toBe(0);
		expect(mock.requests.at(-1)).toMatchObject({ method: 'POST', body: 'alice,bob,ghost' });
		await expect(
			client.users(
				Array.from({ length: 301 }, (_, i) => `u${i}`),
				options
			)
		).rejects.toThrow(/300/);
	});

	it('reads the rating history', async () => {
		const history = await client.ratingHistory('alice', options);
		expect(history.find((h) => h.name === 'Blitz')?.points).toHaveLength(3);
		await expect(client.ratingHistory('nobody', options)).rejects.toMatchObject({
			kind: 'http',
			status: 404
		});
	});

	it('refuses ids that could change the request path', async () => {
		await expect(client.arena('../../api/account', options)).rejects.toMatchObject({
			kind: 'parse'
		});
		await expect(client.ratingHistory('a/b', options)).rejects.toMatchObject({ kind: 'parse' });
	});

	it('uses no credential on public reads and never a token in the URL', async () => {
		await client.arenaResults('fin00001', () => undefined, options);
		await client.arena('fin00001', options);
		expect(mock.requests.every((r) => r.authorization === undefined)).toBe(true);
		expect(
			mock.requests.every((r) => !JSON.stringify(r.query).includes('organizer-secret'))
		).toBe(true);
	});

	it('answers a 429 with a lane pause and an outage with a network error', async () => {
		mock.behaviour.rateLimit = { count: 1, retryAfter: 120 };
		await expect(client.arena('fin00001', options)).rejects.toMatchObject({ kind: 'paused' });
		expect(lane.isPaused()).toBe(true);
		mock.reset();
		const fresh = new LichessClient(
			new Lane({
				userAgent: 'arena-tests (t@example.org)',
				baseUrl: mock.url,
				minGapMs: 0,
				retryBaseMs: 1,
				allowInsecure: true
			})
		);
		mock.behaviour.outage = true;
		await expect(fresh.arena('fin00001', options)).rejects.toMatchObject({ kind: 'network' });
	});
});
