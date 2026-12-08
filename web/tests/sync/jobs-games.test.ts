import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { tournament, tournamentGame, tournamentResult } from '../../src/lib/server/db/schema.ts';
import { getSyncHealth } from '../../src/lib/server/sync/health.ts';
import {
	gamesKey,
	requestResync,
	tournamentFinalizeJob
} from '../../src/lib/server/sync/jobs/tournamentFinalize.ts';
import {
	gameResult,
	tournamentGamesJob,
	type GamesState
} from '../../src/lib/server/sync/jobs/tournamentGames.ts';
import { tournamentLiveJob } from '../../src/lib/server/sync/jobs/tournamentLive.ts';
import { tournamentsDiscoverJob } from '../../src/lib/server/sync/jobs/tournamentsDiscover.ts';
import { getJson, setJson } from '../../src/lib/server/sync/state.ts';
import type { MockGame } from '../mock-lichess/fixtures.ts';
import { createHarness, seedSeason, type Harness } from './harness.ts';

let h: Harness;
beforeEach(async () => {
	h = await createHarness();
	seedSeason(h.db);
	await h.run(tournamentsDiscoverJob);
	await h.run(tournamentFinalizeJob);
});
afterEach(async () => {
	await h.close();
});

const tid = (lichessId: string) =>
	h.db.select().from(tournament).where(eq(tournament.lichessId, lichessId)).get()!.id;
const stored = (lichessId: string) =>
	h.db
		.select()
		.from(tournamentGame)
		.where(eq(tournamentGame.tournamentId, tid(lichessId)))
		.all();
const state = (lichessId: string) => getJson<GamesState>(h.db, gamesKey(tid(lichessId)));

async function drain() {
	for (let i = 0; i < 10; i++) if ((await h.run(tournamentGamesJob)).skipped) return;
	throw new Error('games job never finished');
}

/** An arena with `players` finished players and `games` games between them, re-finalised. */
async function bigArena(players: number, games: number) {
	const arena = h.mock.arena('fin00001');
	const names = Array.from({ length: players }, (_, i) => `p${String(i).padStart(2, '0')}`);
	arena.results = names.map((id, i) => ({
		rank: i + 1,
		score: 100 - i,
		rating: 1500,
		username: id,
		performance: 1500,
		scores: '2'.repeat(5)
	}));
	arena.games = Array.from({ length: games }, (_, i): MockGame => {
		const white = names[i % players]!;
		const black =
			names[(i * 7 + 1 + (i % players === (i * 7 + 1) % players ? 1 : 0)) % players]!;
		const base = h.mock.arena('man00001');
		void base;
		return {
			id: `gm${String(i).padStart(5, '0')}`,
			rated: true,
			variant: 'standard',
			speed: 'blitz',
			perf: 'blitz',
			createdAt: 1,
			lastMoveAt: 2,
			status: 'mate',
			winner: 'white',
			players: {
				white: { user: { id: white, name: white }, rating: 1500 },
				black: {
					user: { id: black === white ? names[(i + 1) % players]! : black, name: black },
					rating: 1500
				}
			},
			clocks: [100, 100]
		};
	});
	requestResync(h.db, tid('fin00001'), h.clock.now);
	await h.run(tournamentFinalizeJob);
	h.db.delete(tournamentGame).run();
	setJson(h.db, gamesKey(tid('fin00001')), { done: false, next: 0, stored: 0 }, h.clock.now);
	return arena;
}

describe('tournament_games', () => {
	it('exports per player with clocks, accuracy and evals, finalists first, and is idempotent', async () => {
		await drain();
		expect(stored('fin00001')).toHaveLength(3);
		expect(stored('swiss001')).toHaveLength(1);
		const first = stored('fin00001').find((g) => g.id === 'g0000001')!;
		expect(first).toMatchObject({
			whiteId: 'alice',
			blackId: 'bob',
			result: 'white',
			accuracy: { alice: 88, bob: 79 },
			evals: [{ eval: 20 }, { eval: -15 }]
		});
		expect(first.clocks).toHaveLength(6);
		const requests = h.mock.requests.filter((r) => r.path.endsWith('/fin00001/games'));
		expect(requests.map((r) => r.query.player)).toEqual(['alice', 'bob', 'carol', 'dave']);
		expect(requests[0]?.query).toMatchObject({
			clocks: 'true',
			evals: 'true',
			accuracy: 'true'
		});
		const before = h.mock.requests.length;
		expect((await h.run(tournamentGamesJob)).skipped).toBe(true);
		expect(h.mock.requests.length).toBe(before);
	});

	it('derives the swiss games played from the export, skipping absent players', async () => {
		await drain();
		const rows = new Map(
			h.db
				.select()
				.from(tournamentResult)
				.where(eq(tournamentResult.tournamentId, tid('swiss001')))
				.all()
				.map((r) => [r.userId, r.gamesPlayed])
		);
		expect(Object.fromEntries(rows)).toEqual({ alice: 1, bob: 1, carol: 0 });
		const requests = h.mock.requests.filter((r) => r.path.endsWith('/swiss001/games'));
		expect(requests.map((r) => r.query.player)).toEqual(['alice', 'bob']);
	});

	it('starts only when the lane is idle', async () => {
		const release = h.mock.slowStreams();
		const busy = h.client.teamMembers('arena-team', () => undefined, { priority: 'live' });
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(h.lane.isIdle()).toBe(false);
		const result = await h.run(tournamentGamesJob);
		expect(result).toMatchObject({ skipped: true, nextRunAt: h.clock.now + 30_000 });
		release();
		await busy;
	});

	it('loses at most the player in flight when killed mid-stream', async () => {
		await bigArena(6, 60);
		const release = h.mock.slowStreams();
		const controller = new AbortController();
		const killed = h.run(tournamentGamesJob, controller.signal);
		await new Promise((resolve) => setTimeout(resolve, 20));
		controller.abort();
		release();
		await expect(killed).rejects.toThrow();
		expect(state('fin00001')?.next).toBe(0);
		h.mock.behaviour = {};
		await drain();
		expect(stored('fin00001')).toHaveLength(60);
		expect(state('fin00001')?.done).toBe(true);
	});

	it('yields mid-stream to a queued live call once one player is done, and resumes', async () => {
		await bigArena(6, 60);
		let lines = 0;
		let live: Promise<unknown> | undefined;
		h.mock.behaviour.gamesPerSecond = 1000;
		h.mock.sleep = async () => {
			// 30 lines in: the first player is done and the second is streaming
			if (++lines === 30)
				live = h.client.teamMembers('arena-team', () => undefined, { priority: 'live' });
		};
		const result = await h.run(tournamentGamesJob);
		await live;
		expect(result).toMatchObject({ partial: true, nextRunAt: h.clock.now + 15_000 });
		expect(state('fin00001')?.next).toBe(1);
		expect(state('fin00001')?.done).toBe(false);
		h.mock.sleep = async () => undefined;
		await drain();
		expect(stored('fin00001')).toHaveLength(60);
	});

	it('re-reads the games after a re-sync changed the results', async () => {
		await drain();
		h.mock.arena('fin00001').games[0]!.winner = 'black';
		h.clock.now += 1000;
		setJson(
			h.db,
			gamesKey(tid('fin00001')),
			{ done: false, next: 0, stored: 0, since: h.clock.now },
			h.clock.now
		);
		await drain();
		expect(stored('fin00001').find((g) => g.id === 'g0000001')?.result).toBe('black');
	});

	it('rotates: one failing tournament backs off on its own and never blocks the others', async () => {
		h.mock.behaviour.failPath = '/fin00001/games';
		const result = await h.run(tournamentGamesJob);
		expect(result.failedItems).toBe(1);
		expect(stored('swiss001')).toHaveLength(1);
		expect(state('fin00001')).toMatchObject({ attempts: 1, retryAt: h.clock.now + 120_000 });
		expect(getSyncHealth({ db: h.db, now: h.clock.now }).gamesBacklog).toBe(1);
		expect((await h.run(tournamentGamesJob)).skipped).toBe(true); // backing off
		h.mock.behaviour = {};
		h.clock.now += 120_000;
		await drain();
		expect(stored('fin00001')).toHaveLength(3);
		expect(state('fin00001')).toMatchObject({ done: true, attempts: 0 });
		expect(getSyncHealth({ db: h.db, now: h.clock.now }).gamesBacklog).toBe(0);
	});

	it('completes a 1000-game export across several yields on a throttled Lichess (25 games/s)', async () => {
		await bigArena(40, 1000);
		h.mock.behaviour.gamesPerSecond = 25;
		h.mock.sleep = async (ms) => void (h.clock.now += ms); // fake time: throttling costs no real wait
		let yields = 0;
		for (let i = 0; i < 60; i++) {
			await h.run(tournamentLiveJob); // schedules the next live fetch 14 s ahead
			const result = await h.run(tournamentGamesJob);
			if (result.skipped) break;
			if (result.partial) yields++;
			h.clock.now += 15_000;
		}
		expect(yields).toBeGreaterThanOrEqual(3);
		expect(stored('fin00001')).toHaveLength(1000);
		expect(state('fin00001')).toMatchObject({ done: true, next: 40 });
	});
});

describe('gameResult', () => {
	it('is a draw for any finished game without a winner; only unfinished ones are void', () => {
		expect(gameResult({ status: 'draw' })).toBe('draw');
		expect(gameResult({ status: 'stalemate' })).toBe('draw');
		expect(gameResult({ status: 'outoftime' })).toBe('draw');
		expect(gameResult({ status: 'variantEnd' })).toBe('draw');
		for (const status of ['aborted', 'noStart', 'created', 'started', 'unknownFinish']) {
			expect(gameResult({ status })).toBe('void');
		}
		expect(gameResult({ status: 'mate', winner: 'black' })).toBe('black');
	});
});
