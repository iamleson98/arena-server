import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { tournament, tournamentResult } from '../../src/lib/server/db/schema.ts';
import { onResultsChanged, type ResultsChanged } from '../../src/lib/server/sync/events.ts';
import { getSyncHealth, LANE_PAUSE_KEY } from '../../src/lib/server/sync/health.ts';
import {
	tournamentLiveJob,
	LIVE_CADENCE_MS
} from '../../src/lib/server/sync/jobs/tournamentLive.ts';
import { tournamentsDiscoverJob } from '../../src/lib/server/sync/jobs/tournamentsDiscover.ts';
import { Scheduler } from '../../src/lib/server/sync/scheduler.ts';
import { setJson } from '../../src/lib/server/sync/state.ts';
import { createHarness, seedSeason, type Harness } from './harness.ts';

let h: Harness;
beforeEach(async () => {
	h = await createHarness({
		onPause: (until, backoffMs) =>
			setJson(h.db, LANE_PAUSE_KEY, { until, backoffMs }, h.clock.now)
	});
	seedSeason(h.db);
	await h.run(tournamentsDiscoverJob);
	h.mock.requests.length = 0;
});
afterEach(async () => {
	await h.close();
});

const runningId = () =>
	h.db.select().from(tournament).where(eq(tournament.lichessId, 'run00001')).get()!.id;
const rank = (user: string) =>
	h.db
		.select()
		.from(tournamentResult)
		.where(
			and(eq(tournamentResult.tournamentId, runningId()), eq(tournamentResult.userId, user))
		)
		.get();
const calls = (suffix: string) => h.mock.requests.filter((r) => r.path.endsWith(suffix)).length;

describe('tournament_live', () => {
	it('writes the running tournament with final=0', async () => {
		const result = await h.run(tournamentLiveJob);
		expect(result.items).toBe(3);
		const rows = h.db
			.select()
			.from(tournamentResult)
			.where(eq(tournamentResult.tournamentId, runningId()))
			.all();
		expect(rows).toHaveLength(3);
		expect(rows.every((r) => !r.final)).toBe(true);
		expect(rank('alice')).toMatchObject({ lichessRank: 1, score: 12, performance: 1720 });
	});

	it('reads the single-tournament endpoint every 15 s and the results every 60 s', async () => {
		await h.run(tournamentLiveJob);
		expect([calls('/run00001'), calls('/run00001/results')]).toEqual([1, 1]);
		for (let i = 0; i < 3; i++) {
			h.clock.now += LIVE_CADENCE_MS;
			await h.run(tournamentLiveJob);
		}
		expect([calls('/run00001'), calls('/run00001/results')]).toEqual([4, 1]);
		h.clock.now += LIVE_CADENCE_MS;
		await h.run(tournamentLiveJob);
		expect([calls('/run00001'), calls('/run00001/results')]).toEqual([5, 2]);
		expect(
			h.mock.requests
				.filter((r) => r.path.endsWith('/results'))
				.every((r) => r.query.nb === '200' && !r.query.sheet)
		).toBe(true);
	});

	it('shows a rank change from Lichess within 30 s and announces it', async () => {
		await h.run(tournamentLiveJob);
		const events: ResultsChanged[] = [];
		const off = onResultsChanged((e) => events.push(e));
		const arena = h.mock.arena('run00001');
		arena.results = [
			{ ...arena.results[1]!, rank: 1, score: 14 },
			{ ...arena.results[0]!, rank: 2, score: 12 },
			arena.results[2]!
		];
		h.clock.now += 15_000;
		await h.run(tournamentLiveJob);
		off();
		expect(rank('bob')).toMatchObject({ lichessRank: 1, score: 14 });
		expect(rank('alice')?.lichessRank).toBe(2);
		expect(events).toMatchObject([{ final: false, changed: 2, tournamentId: runningId() }]);
	});

	it('removes players Lichess dropped from a complete live stream', async () => {
		await h.run(tournamentLiveJob);
		h.mock.arena('run00001').results.pop();
		h.clock.now += 60_000;
		await h.run(tournamentLiveJob);
		expect(rank('carol')).toBeUndefined();
	});

	it('hands the tournament to finalize when Lichess says it finished', async () => {
		await h.run(tournamentLiveJob);
		h.mock.arena('run00001').status = 30;
		h.clock.now += 15_000;
		await h.run(tournamentLiveJob);
		expect(
			h.db.select().from(tournament).where(eq(tournament.id, runningId())).get()?.status
		).toBe('finished');
	});

	it('writes no stray live rows once the tournament left the running state', async () => {
		const arena = h.mock.arena('run00001');
		arena.results = Array.from({ length: 13 }, (_, i) => ({
			rank: i + 1,
			score: 40 - i,
			rating: 1500,
			username: `Runner${i}`,
			performance: 1500
		}));
		await h.run(tournamentLiveJob);
		const rows = () =>
			h.db
				.select()
				.from(tournamentResult)
				.where(eq(tournamentResult.tournamentId, runningId()))
				.all();
		expect(rows()).toHaveLength(13);
		arena.results.push({
			rank: 14,
			score: 1,
			rating: 1500,
			username: 'Latecomer',
			performance: 1500
		});
		h.clock.now += 60_000;
		const release = h.mock.slowStreams();
		const running = h.run(tournamentLiveJob);
		await new Promise((resolve) => setTimeout(resolve, 20));
		// finalize takes over while the results stream is still open
		h.db
			.update(tournament)
			.set({ status: 'finished' })
			.where(eq(tournament.id, runningId()))
			.run();
		release();
		await running;
		expect(rows().find((r) => r.userId === 'latecomer')).toBeUndefined();
		expect(rows()).toHaveLength(13);
	});

	it('does nothing when no season tournament is running', async () => {
		h.db.update(tournament).set({ status: 'finished' }).run();
		expect((await h.run(tournamentLiveJob)).skipped).toBe(true);
	});

	it('keeps the last data and turns stale on an outage or a 429', async () => {
		const scheduler = new Scheduler({
			db: h.db,
			jobs: [tournamentLiveJob],
			context: {
				db: h.db,
				client: h.client,
				lane: h.lane,
				tokens: h.tokens,
				config: h.config
			},
			now: () => h.clock.now
		});
		scheduler.start();
		const tick = async () => {
			await scheduler.tick();
			await scheduler.settled();
		};
		await tick();
		const before = rank('alice');
		expect(getSyncHealth({ db: h.db, now: h.clock.now }).jobs[0]).toMatchObject({
			stale: false,
			lagMs: 0
		});

		h.mock.behaviour.outage = true;
		h.mock.arena('run00001').results[0]!.score = 99;
		for (let i = 0; i < 4; i++) {
			h.clock.now += 20_000;
			await tick();
		}
		expect(rank('alice')).toEqual(before);
		const health = getSyncHealth({ db: h.db, now: h.clock.now }).jobs[0]!;
		expect(health.stale).toBe(true);
		expect(health.lagMs).toBe(80_000);
		expect(health.lastError).not.toBeNull();

		h.mock.behaviour = { rateLimit: { count: 1 } };
		h.clock.now += 120_000;
		await tick();
		const paused = getSyncHealth({ db: h.db, now: h.clock.now });
		expect(paused.lanePausedUntil).toBe(h.clock.now + 60_000);
		expect(rank('alice')).toEqual(before);

		h.clock.now += 61_000;
		await tick();
		await tick();
		expect(rank('alice')?.score).toBe(99);
		expect(getSyncHealth({ db: h.db, now: h.clock.now }).jobs[0]?.stale).toBe(false);
		await scheduler.stop();
	});
});
