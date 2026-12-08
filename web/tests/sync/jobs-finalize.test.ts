import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { lichessSnapshot, tournament, tournamentResult } from '../../src/lib/server/db/schema.ts';
import { onResultsChanged, type ResultsChanged } from '../../src/lib/server/sync/events.ts';
import {
	BLOCK_AFTER,
	FINALIZE_OFFSETS_MS,
	acceptBlockedFinalize,
	blockedKey,
	requestResync,
	diffKey,
	finalizeKey,
	gamesKey,
	nextFinalizeStep,
	recomputeKey,
	tournamentFinalizeJob,
	type FinalizeState
} from '../../src/lib/server/sync/jobs/tournamentFinalize.ts';
import { tournamentsDiscoverJob } from '../../src/lib/server/sync/jobs/tournamentsDiscover.ts';
import { getSyncHealth } from '../../src/lib/server/sync/health.ts';
import { getJson, getState } from '../../src/lib/server/sync/state.ts';
import { createHarness, seedSeason, type Harness } from './harness.ts';

let h: Harness;
beforeEach(async () => {
	h = await createHarness();
	seedSeason(h.db);
	h.mock.arena('fin00001').startsAt = h.clock.now - 65 * 60_000; // finished five minutes ago
	await h.run(tournamentsDiscoverJob);
});
afterEach(async () => {
	await h.close();
});

const tid = (lichessId: string) =>
	h.db.select().from(tournament).where(eq(tournament.lichessId, lichessId)).get()!.id;
const results = (lichessId: string) =>
	h.db
		.select()
		.from(tournamentResult)
		.where(eq(tournamentResult.tournamentId, tid(lichessId)))
		.all();
const snapshots = (lichessId: string) =>
	h.db
		.select()
		.from(lichessSnapshot)
		.where(eq(lichessSnapshot.refId, tid(lichessId)))
		.all();

describe('tournament_finalize', () => {
	it('stores final results and a snapshot once Lichess reports finished', async () => {
		const events: ResultsChanged[] = [];
		const off = onResultsChanged((e) => events.push(e));
		expect((await h.run(tournamentFinalizeJob)).items).toBe(3);
		off();
		const rows = results('fin00001');
		expect(rows).toHaveLength(4);
		expect(rows.every((r) => r.final)).toBe(true);
		expect(rows.find((r) => r.userId === 'alice')).toMatchObject({
			lichessRank: 1,
			score: 30,
			performance: 1750
		});
		expect(results('swiss001')).toHaveLength(3);
		expect(snapshots('fin00001')).toHaveLength(1);
		expect(
			h.db
				.select()
				.from(tournamentResult)
				.where(eq(tournamentResult.tournamentId, tid('run00001')))
				.all()
		).toHaveLength(0);
		expect(getState(h.db, recomputeKey(tid('fin00001')))).toBeDefined();
		expect(recomputeKey('x')).toBe('recompute:t:x');
		expect(events.filter((e) => e.final)).toHaveLength(3);
	});

	it('freezes the field at the accepted players who played, not at every streamed row', async () => {
		const arena = h.mock.arena('fin00001');
		arena.results[3]!.scores = ''; // dave joined and never played
		arena.results.push({
			rank: 5,
			score: 1,
			rating: 1500,
			username: 'Eve', // not a participant of the season
			performance: 1500,
			scores: '2'
		});
		await h.run(tournamentFinalizeJob);
		expect(results('fin00001')).toHaveLength(5);
		expect(
			h.db
				.select()
				.from(tournament)
				.where(eq(tournament.id, tid('fin00001')))
				.get()!.fieldSize
		).toBe(3);
	});

	it('follows the D-10 re-sync schedule and is idempotent', async () => {
		await h.run(tournamentFinalizeJob);
		const rowsAfterFirst = results('fin00001');
		const state = getJson<FinalizeState>(h.db, finalizeKey(tid('fin00001')))!;
		const finishedAt = h.db
			.select()
			.from(tournament)
			.where(eq(tournament.id, tid('fin00001')))
			.get()!.finishedAt!;
		expect(state).toMatchObject({
			step: 1,
			nextAt: finishedAt + 600_000,
			attempts: 0,
			lastError: null
		});
		expect((await h.run(tournamentFinalizeJob)).skipped).toBe(true);
		h.clock.now = finishedAt + 600_000;
		await h.run(tournamentFinalizeJob);
		expect(results('fin00001').map((r) => ({ ...r, fetchedAt: 0 }))).toEqual(
			rowsAfterFirst.map((r) => ({ ...r, fetchedAt: 0 }))
		);
		expect(snapshots('fin00001')).toHaveLength(1);
		expect(getJson<FinalizeState>(h.db, finalizeKey(tid('fin00001')))?.step).toBe(2);
	});

	it('records a diff, flags a recompute and re-queues the games when results change later', async () => {
		await h.run(tournamentFinalizeJob);
		const finishedAt = h.db
			.select()
			.from(tournament)
			.where(eq(tournament.id, tid('fin00001')))
			.get()!.finishedAt!;
		const arena = h.mock.arena('fin00001');
		arena.results = arena.results
			.filter((r) => r.username !== 'Alice')
			.map((r, i) => ({ ...r, rank: i + 1 }));
		const events: ResultsChanged[] = [];
		const off = onResultsChanged((e) => events.push(e));
		h.clock.now = finishedAt + 600_000;
		await h.run(tournamentFinalizeJob);
		off();
		const rows = results('fin00001');
		expect(rows.map((r) => r.userId).sort()).toEqual(['bob', 'carol', 'dave']);
		expect(rows.find((r) => r.userId === 'bob')?.lichessRank).toBe(1);
		const diff = getJson<{ removed: string[]; changed: { userId: string }[] }>(
			h.db,
			diffKey(tid('fin00001'))
		)!;
		expect(diff.removed).toEqual(['alice']);
		expect(diff.changed.map((c) => c.userId).sort()).toEqual(['bob', 'carol', 'dave']);
		expect(snapshots('fin00001')).toHaveLength(2);
		expect(
			getJson<{ done: boolean; since: number }>(h.db, gamesKey(tid('fin00001')))
		).toMatchObject({
			done: false,
			since: h.clock.now
		});
		expect(events).toMatchObject([{ final: true, changed: 4 }]);
	});

	it('never finalises from a truncated or partly unparseable stream', async () => {
		h.mock.behaviour.truncate = true;
		await failing();
		expect(
			h.db.select().from(tournamentResult).where(eq(tournamentResult.final, true)).all()
		).toHaveLength(0);
		expect(snapshots('fin00001')).toHaveLength(0);
		h.clock.now += 3_600_000;
		h.mock.behaviour = { malformedLine: true };
		await failing(/incomplete/);
		expect(
			h.db.select().from(tournamentResult).where(eq(tournamentResult.final, true)).all()
		).toHaveLength(0);
		h.clock.now += 3_600_000;
		h.mock.behaviour = {};
		expect((await h.run(tournamentFinalizeJob)).items).toBe(3);
	});

	it('waits when Lichess does not report the tournament finished yet', async () => {
		h.mock.arena('fin00001').status = 20;
		h.mock.arena('man00001').status = 20;
		h.mock.swiss('swiss001').status = 'started';
		expect((await h.run(tournamentFinalizeJob)).items).toBe(0);
		expect(h.db.select().from(tournamentResult).all()).toHaveLength(0);
	});

	it('leaves the last data in place when Lichess is down', async () => {
		await h.run(tournamentFinalizeJob);
		const finishedAt = h.db
			.select()
			.from(tournament)
			.where(eq(tournament.id, tid('fin00001')))
			.get()!.finishedAt!;
		h.mock.behaviour.outage = true;
		h.clock.now = finishedAt + 600_000;
		await expect(h.run(tournamentFinalizeJob)).rejects.toThrow();
		expect(results('fin00001')).toHaveLength(4);
		expect(
			h.db
				.select()
				.from(tournamentResult)
				.where(
					and(
						eq(tournamentResult.tournamentId, tid('fin00001')),
						eq(tournamentResult.final, true)
					)
				)
				.all()
		).toHaveLength(4);
	});
});

/** One run in which at least one tournament fails (the job may still succeed for others). */
const failing = async (pattern?: RegExp) => {
	let failure: unknown;
	let failed = 0;
	try {
		failed = (await h.run(tournamentFinalizeJob)).failedItems ?? 0;
	} catch (error) {
		failure = error;
	}
	if (failure) {
		if (pattern) expect(String(failure)).toMatch(pattern);
	} else expect(failed).toBeGreaterThan(0);
};

const finishedAtOf = (lichessId: string) =>
	h.db.select().from(tournament).where(eq(tournament.lichessId, lichessId)).get()!.finishedAt!;

describe('who played and the frozen field', () => {
	it('stores games played from the arena sheet, the swiss tie-break and absence, and freezes the field size', async () => {
		await h.run(tournamentFinalizeJob);
		const arena = new Map(results('fin00001').map((r) => [r.userId, r]));
		expect(arena.get('alice')).toMatchObject({ gamesPlayed: 5, tieBreak: null, absent: false });
		expect(arena.get('dave')?.gamesPlayed).toBe(2);
		const swiss = new Map(results('swiss001').map((r) => [r.userId, r]));
		expect(swiss.get('alice')).toMatchObject({
			tieBreak: 4.5,
			absent: false,
			gamesPlayed: null
		});
		expect(swiss.get('carol')).toMatchObject({ absent: true, tieBreak: 1 });
		expect(
			h.db
				.select()
				.from(tournament)
				.where(eq(tournament.id, tid('fin00001')))
				.get()?.fieldSize
		).toBe(4);
		expect(
			h.db
				.select()
				.from(tournament)
				.where(eq(tournament.id, tid('swiss001')))
				.get()?.fieldSize
		).toBe(2); // carol was absent: she is a row, not part of the field
		// frozen: a later re-sync after a player dropped out keeps the original field size
		const arenaMock = h.mock.arena('fin00001');
		arenaMock.results = arenaMock.results.slice(1).map((r, i) => ({ ...r, rank: i + 1 }));
		h.clock.now = finishedAtOf('fin00001') + 600_000;
		await h.run(tournamentFinalizeJob);
		expect(
			h.db
				.select()
				.from(tournament)
				.where(eq(tournament.id, tid('fin00001')))
				.get()?.fieldSize
		).toBe(4);
	});

	it('asks for the sheet on finalize only, never on the live path', async () => {
		await h.run(tournamentFinalizeJob);
		const asked = h.mock.requests.filter((r) => r.path.endsWith('/fin00001/results'));
		expect(asked.map((r) => r.query.sheet)).toEqual(['true']);
	});

	it('parses performance and rating leniently but rank, username and score strictly', async () => {
		const arena = h.mock.arena('fin00001');
		(arena.results[1] as unknown as Record<string, unknown>).performance = 'n/a';
		(arena.results[2] as unknown as Record<string, unknown>).rating = null;
		await h.run(tournamentFinalizeJob);
		const rows = new Map(results('fin00001').map((r) => [r.userId, r]));
		expect(rows.get('bob')?.performance).toBeNull();
		expect(rows.get('carol')?.rating).toBeNull();
		expect(rows.size).toBe(4);
		(arena.results[0] as unknown as Record<string, unknown>).score = 'lots';
		h.clock.now += 3_600_000;
		await failing(/incomplete/);
		expect(results('fin00001').find((r) => r.userId === 'alice')?.score).toBe(30);
	});
});

describe('a finalize that cannot complete never stalls silently', () => {
	const advance = () => {
		h.clock.now += 3_600_001;
	};

	it('treats a clean early end of stream as a short count and backs off 2 min to 1 h', async () => {
		h.mock.arena('fin00001').nbPlayers = 4; // Lichess says 4 players ...
		h.mock.behaviour.earlyEof = 2; // ... but the stream ends cleanly after two lines
		await failing(/2\/4/);
		expect(results('fin00001')).toHaveLength(0);
		const state = () => getJson<FinalizeState>(h.db, finalizeKey(tid('fin00001')))!;
		expect(state()).toMatchObject({
			attempts: 1,
			retryAt: h.clock.now + 120_000,
			short: { got: 2, expected: 4, count: 1 }
		});
		expect((await h.run(tournamentFinalizeJob)).skipped).toBe(true); // backing off
		h.clock.now += 120_000;
		await failing();
		expect(state().retryAt).toBe(h.clock.now + 240_000);
		const health = getSyncHealth({ db: h.db, now: h.clock.now });
		expect(
			health.failingFinalizations.find((f) => f.tournamentId === tid('fin00001'))
		).toMatchObject({
			attempts: 2,
			lastError: expect.stringContaining('2/4')
		});
		expect(health.oldestUnfinalizedAgeMs).toBeGreaterThan(0);
	});

	it('blocks after identical short counts, reports it, and lets an admin accept the count', async () => {
		h.mock.arena('fin00001').nbPlayers = 4;
		h.mock.behaviour.earlyEof = 2;
		for (let i = 0; i < BLOCK_AFTER; i++) {
			advance();
			await failing();
		}
		const blocked = getJson<{ reason: string; got: number; expected: number }>(
			h.db,
			blockedKey(tid('fin00001'))
		);
		expect(blocked).toMatchObject({ reason: 'short_count', got: 2, expected: 4 });
		const health = getSyncHealth({ db: h.db, now: h.clock.now });
		expect(health.blockedFinalizations).toContainEqual(
			expect.objectContaining({ tournamentId: tid('fin00001'), got: 2, expected: 4 })
		);
		expect(results('man00001')).toHaveLength(1); // the unaffected tournament finalised on its own
		advance();
		expect((await h.run(tournamentFinalizeJob)).skipped).toBe(true); // blocked ones are left alone
		expect(results('fin00001')).toHaveLength(0);
		expect(acceptBlockedFinalize(h.db, tid('fin00001'), h.clock.now)).toBe(true);
		expect(acceptBlockedFinalize(h.db, tid('fin00001'), h.clock.now)).toBe(false);
		await h.run(tournamentFinalizeJob);
		expect(results('fin00001')).toHaveLength(2);
		expect(results('fin00001').every((r) => r.final)).toBe(true);
		expect(
			getSyncHealth({ db: h.db, now: h.clock.now }).blockedFinalizations.map(
				(b) => b.tournamentId
			)
		).toEqual([tid('swiss001')]);
	});

	it('a different count restarts the identical-count tally', async () => {
		h.mock.arena('fin00001').nbPlayers = 4;
		h.mock.behaviour.earlyEof = 2;
		advance();
		await failing();
		h.mock.behaviour.earlyEof = 3;
		advance();
		await failing();
		expect(getJson<FinalizeState>(h.db, finalizeKey(tid('fin00001')))?.short).toMatchObject({
			got: 3,
			count: 1
		});
	});

	it('survives a tournament Lichess deleted (404) and blocks it after repeated 404s', async () => {
		h.mock.data.arenas = h.mock.data.arenas.filter((a) => a.id !== 'man00001');
		for (let i = 0; i < BLOCK_AFTER; i++) {
			advance();
			await failing(/404/);
		}
		expect(getJson<{ reason: string }>(h.db, blockedKey(tid('man00001')))?.reason).toBe(
			'not_found'
		);
		expect(results('fin00001')).toHaveLength(4);
	});
});

describe('requestResync', () => {
	it('forces a fresh fetch without touching the schedule', async () => {
		await h.run(tournamentFinalizeJob);
		const before = getJson<FinalizeState>(h.db, finalizeKey(tid('fin00001')))!;
		expect((await h.run(tournamentFinalizeJob)).skipped).toBe(true);
		h.mock.arena('fin00001').results[0]!.score = 99;
		expect(requestResync(h.db, tid('fin00001'), h.clock.now)).toBe(true);
		expect(requestResync(h.db, tid('run00001'), h.clock.now)).toBe(false);
		const events: ResultsChanged[] = [];
		const off = onResultsChanged((e) => events.push(e));
		expect((await h.run(tournamentFinalizeJob)).items).toBe(1);
		off();
		expect(results('fin00001').find((r) => r.userId === 'alice')?.score).toBe(99);
		expect(getJson<FinalizeState>(h.db, finalizeKey(tid('fin00001')))).toEqual(before);
		expect(events).toMatchObject([{ final: true, changed: 1 }]);
		expect((await h.run(tournamentFinalizeJob)).skipped).toBe(true); // the flag is consumed
	});
});

describe('snapshot revert', () => {
	it('recognises A -> B -> A and does not diff forever', async () => {
		await h.run(tournamentFinalizeJob);
		const arena = h.mock.arena('fin00001');
		const original = structuredClone(arena.results);
		const events: ResultsChanged[] = [];
		const off = onResultsChanged((e) => events.push(e));
		const at = (minutes: number) => {
			h.clock.now = finishedAtOf('fin00001') + minutes * 60_000;
		};
		arena.results[0]!.score = 50;
		at(10);
		await h.run(tournamentFinalizeJob);
		arena.results = structuredClone(original);
		at(60);
		await h.run(tournamentFinalizeJob);
		expect(snapshots('fin00001')).toHaveLength(2); // A is reused, not duplicated
		const diff = getJson<{ at: number; changed: { userId: string }[] }>(
			h.db,
			diffKey(tid('fin00001'))
		)!;
		expect(diff.changed.map((c) => c.userId)).toEqual(['alice']); // B -> A is a change too
		at(24 * 60);
		await h.run(tournamentFinalizeJob);
		expect(events.filter((e) => e.changed > 0)).toHaveLength(2); // B, then back to A
		expect(getJson<{ at: number }>(h.db, diffKey(tid('fin00001')))?.at).toBe(diff.at); // quiet after
		off();
		expect(results('fin00001').find((r) => r.userId === 'alice')?.score).toBe(30);
	});
});

describe('nextFinalizeStep', () => {
	it('walks +10 min, +1 h, +24 h, then daily for 7 days', () => {
		const offsets = FINALIZE_OFFSETS_MS.map((o) => o / 60_000);
		expect(offsets.slice(0, 4)).toEqual([0, 10, 60, 1440]);
		expect(FINALIZE_OFFSETS_MS.at(-1)).toBe(7 * 86_400_000);
	});

	it('skips offsets already in the past after downtime', () => {
		const state = nextFinalizeStep(0, 0, 2 * 3_600_000);
		expect(state.step).toBe(3);
		expect(state.nextAt).toBe(86_400_000);
	});

	it('ends after the last offset', () => {
		const state = nextFinalizeStep(0, FINALIZE_OFFSETS_MS.length - 1, 8 * 86_400_000);
		expect(state.step).toBe(FINALIZE_OFFSETS_MS.length);
		expect(state.nextAt).toBe(Number.MAX_SAFE_INTEGER);
	});
});
