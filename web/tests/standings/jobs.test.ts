import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { season, seasonLive, seasonStanding, user } from '../../src/lib/server/db/schema.ts';
import { officialDirty, resetDirty } from '../../src/lib/server/standings/dirty.ts';
import {
	LIVE_MIN_INTERVAL_MS,
	RECOMPUTE_DEBOUNCE_MS,
	RECOMPUTE_MAX_WAIT_MS,
	STANDINGS_JOBS,
	liveProjectionJob,
	standingsRecomputeJob
} from '../../src/lib/server/standings/jobs.ts';
import { emitResultsChanged } from '../../src/lib/server/sync/events.ts';
import type { JobContext } from '../../src/lib/server/sync/types.ts';
import {
	DAY,
	SEASON_ID,
	T0,
	addResults,
	addTournament,
	seedRace,
	seedSeason,
	tempDb,
	type TestDb
} from './world.ts';

const NOW = T0 + 70 * DAY;
let t: TestDb;
let users: number[];
let clock: number;

const ctx = (): JobContext => ({ db: t.db, now: () => clock }) as unknown as JobContext;
const standings = () => t.db.select().from(seasonStanding).all();
const flagged = (at: number, seasonId: string | null = SEASON_ID) =>
	officialDirty.mark(seasonId, at);

beforeEach(() => {
	t = tempDb();
	users = seedSeason(t.db);
	seedRace(t.db, users, 3);
	clock = NOW;
	resetDirty();
});
afterEach(() => {
	resetDirty();
	t.close();
});

describe('registration', () => {
	it('exports the three jobs with unique names, none of them a long timer', () => {
		expect(STANDINGS_JOBS.map((j) => j.name)).toEqual([
			'season_clock',
			'standings_recompute',
			'live_projection'
		]);
		expect(STANDINGS_JOBS.every((j) => j.onDemand === true && j.cadenceMs <= 5000)).toBe(true);
	});
});

describe('standings_recompute', () => {
	it('is idle without a change', async () => {
		await expect(standingsRecomputeJob.run(ctx())).resolves.toEqual({
			items: 0,
			skipped: true
		});
		expect(standings()).toHaveLength(0);
	});

	it('debounces a burst, then recomputes once and consumes the marks', async () => {
		flagged(clock);
		await expect(standingsRecomputeJob.run(ctx())).resolves.toMatchObject({ skipped: true });
		expect(standings()).toHaveLength(0);
		clock += RECOMPUTE_DEBOUNCE_MS;
		await expect(standingsRecomputeJob.run(ctx())).resolves.toEqual({ items: 1 });
		expect(standings()).toHaveLength(10);
		expect(officialDirty.dirty).toBe(false);
		await expect(standingsRecomputeJob.run(ctx())).resolves.toMatchObject({ skipped: true });
	});

	it('never waits longer than the max wait while changes keep arriving', async () => {
		flagged(clock);
		clock += RECOMPUTE_MAX_WAIT_MS - 500;
		flagged(clock);
		await expect(standingsRecomputeJob.run(ctx())).resolves.toMatchObject({ skipped: true });
		clock += 500;
		flagged(clock);
		await expect(standingsRecomputeJob.run(ctx())).resolves.toEqual({ items: 1 });
	});

	it('a mark without a season recomputes every open season: a disabled user leaves', async () => {
		t.db.update(user).set({ disabled: true }).where(eq(user.id, users[1]!)).run();
		flagged(clock, null);
		clock += RECOMPUTE_DEBOUNCE_MS;
		await expect(standingsRecomputeJob.run(ctx())).resolves.toEqual({ items: 1 });
		expect(standings().some((r) => r.userId === users[1])).toBe(false);
		expect(standings()).toHaveLength(9);
	});

	it('runs after a final-results event and ignores seasons that are not open', async () => {
		emitResultsChanged({
			tournamentId: 't1',
			seasonId: SEASON_ID,
			final: true,
			changed: 1,
			at: clock
		});
		await standingsRecomputeJob.run(ctx()); // subscribes; the event before it is not seen
		emitResultsChanged({
			tournamentId: 't1',
			seasonId: SEASON_ID,
			final: true,
			changed: 1,
			at: clock
		});
		clock += RECOMPUTE_DEBOUNCE_MS;
		await expect(standingsRecomputeJob.run(ctx())).resolves.toEqual({ items: 1 });
		t.db.update(season).set({ status: 'final' }).run();
		t.db.delete(seasonStanding).run();
		flagged(clock);
		clock += RECOMPUTE_DEBOUNCE_MS;
		await expect(standingsRecomputeJob.run(ctx())).resolves.toEqual({ items: 0 });
		expect(standings()).toHaveLength(0);
		expect(officialDirty.dirty).toBe(false);
	});
});

describe('live_projection', () => {
	const live = () => t.db.select().from(seasonLive).get();

	it('computes once at boot, then idles until something changes', async () => {
		await expect(liveProjectionJob.run(ctx())).resolves.toEqual({ items: 1 });
		expect(live()?.computedAt).toBe(clock);
		await expect(liveProjectionJob.run(ctx())).resolves.toMatchObject({ skipped: true });
	});

	it('refreshes at most every 10 s and never writes season_standing', async () => {
		addTournament(t.db, 'running', { startsAt: NOW - DAY, status: 'started' });
		addResults(t.db, 'running', users, { final: false });
		await liveProjectionJob.run(ctx());
		const first = live()!.computedAt;
		expect(standings()).toHaveLength(0);

		clock += 3000;
		emitResultsChanged({
			tournamentId: 'running',
			seasonId: SEASON_ID,
			final: false,
			changed: 2,
			at: clock
		});
		await expect(liveProjectionJob.run(ctx())).resolves.toMatchObject({ skipped: true });
		expect(live()!.computedAt).toBe(first);

		clock = first + LIVE_MIN_INTERVAL_MS;
		await expect(liveProjectionJob.run(ctx())).resolves.toEqual({ items: 1 });
		expect(live()!.computedAt).toBe(clock);
		expect(standings()).toHaveLength(0);
		await expect(liveProjectionJob.run(ctx())).resolves.toMatchObject({ skipped: true });
	});

	it('does not project a season that is not live or closing', async () => {
		t.db.update(season).set({ status: 'review' }).run();
		await expect(liveProjectionJob.run(ctx())).resolves.toMatchObject({ skipped: true });
		expect(live()).toBeUndefined();
	});
});
