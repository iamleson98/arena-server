import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { closeDb } from '../../src/lib/server/db/index.ts';
import { season, syncJob } from '../../src/lib/server/db/schema.ts';
import { liveStandingsResponse, seasonStatusResponse } from '../../src/lib/server/standings/api.ts';
import { recomputeSeason, refreshLive } from '../../src/lib/server/standings/recompute.ts';
import { lastSuccessKey } from '../../src/lib/server/sync/health.ts';
import { setJson } from '../../src/lib/server/sync/state.ts';
import {
	DAY,
	ENDS_AT,
	SEASON_ID,
	T0,
	addResults,
	addTournament,
	seedRace,
	seedSeason,
	tempDb,
	type TestDb
} from './world.ts';

const NOW = T0 + 70 * DAY + 5000;
let t: TestDb;
let users: number[];

beforeEach(() => {
	t = tempDb();
	users = seedSeason(t.db);
	seedRace(t.db, users, 3);
	addTournament(t.db, 'running', { startsAt: T0 + 70 * DAY, status: 'started' });
	addResults(t.db, 'running', [...users].reverse(), { final: false, fetchedAt: NOW - 4000 });
	recomputeSeason(t.db, SEASON_ID, NOW - 8000);
	refreshLive(t.db, SEASON_ID, NOW - 3000);
});
afterEach(() => {
	closeDb();
	delete process.env.DATABASE_PATH;
	t.close();
});

const get = (query = '', ifNoneMatch: string | null = null, now = NOW) =>
	liveStandingsResponse(
		t.db,
		new URL(`https://x.test/api/live/standings${query}`),
		ifNoneMatch,
		now
	);

describe('GET /api/live/standings', () => {
	it('is publicly cacheable, cookie free, and carries an ETag', async () => {
		const res = get();
		expect(res.status).toBe(200);
		expect(res.headers.get('cache-control')).toBe(
			'public, s-maxage=5, stale-while-revalidate=10'
		);
		expect(res.headers.get('set-cookie')).toBeNull();
		expect(res.headers.get('etag')).toMatch(/^"[0-9a-f]{32}"$/);
		expect(res.headers.get('content-type')).toContain('application/json');
	});

	it('returns the season, exact numerators, provisional flags and data ages', async () => {
		const body = await get('?limit=3').json();
		expect(body.serverNow).toBe(NOW);
		expect(body.season).toMatchObject({ id: SEASON_ID, status: 'live', endsAt: ENDS_AT });
		expect(body.pointsDen).toBe(10_000);
		expect(body.official).toMatchObject({
			total: 10,
			page: 1,
			limit: 3,
			computedAt: NOW - 8000
		});
		expect(body.official.rows).toHaveLength(3);
		const first = body.official.rows[0];
		expect(first).toMatchObject({ rank: 1, name: expect.stringMatching(/^U\d\d$/) });
		expect(Number.isInteger(first.pointsNum)).toBe(true);
		expect(body.live.rows).toHaveLength(3);
		expect(body.live.provisionalTournamentIds).toEqual(['running']);
		expect(body.live.rows.some((r: { provisional: boolean }) => r.provisional)).toBe(true);
		expect(body.live.rows[0]).toEqual(
			expect.objectContaining({
				officialPointsNum: expect.any(Number),
				pointsIfEndedNowNum: expect.any(Number),
				officialRank: expect.anything()
			})
		);
		expect(body.age).toEqual({ official: 8000, live: 3000, liveSource: 4000 });
		expect(body.sync).toEqual({ available: true, state: 'disabled', stale: false });
	});

	it('never exposes a user id: rows carry the display name only', async () => {
		const body = await get('?limit=100').json();
		for (const row of [...body.official.rows, ...body.live.rows]) {
			expect(row).not.toHaveProperty('userId');
			expect(row.name).toMatch(/^U\d\d$/);
		}
	});

	it('pages the rows and validates the query with zod', async () => {
		const page2 = await get('?limit=4&page=2').json();
		expect(page2.official.rows.map((r: { rank: number }) => r.rank)).toEqual([5, 6, 7, 8]);
		for (const bad of ['?limit=0', '?limit=101', '?limit=abc', '?page=0', '?page=1.5']) {
			const res = get(bad);
			expect(res.status, bad).toBe(400);
			expect(res.headers.get('cache-control')).toBe('no-store');
		}
	});

	it('revalidates: the ETag ignores the clock and changes with the data', async () => {
		const first = get();
		const etag = first.headers.get('etag')!;
		const later = get('', null, NOW + 3000);
		expect(later.headers.get('etag')).toBe(etag);
		const notModified = get('', `W/${etag}`, NOW + 3000);
		expect(notModified.status).toBe(304);
		expect(await notModified.text()).toBe('');
		expect(notModified.headers.get('cache-control')).toContain('s-maxage=5');
		refreshLive(t.db, SEASON_ID, NOW + 20_000);
		recomputeSeason(t.db, SEASON_ID, NOW + 21_000);
		expect(get().headers.get('etag')).not.toBe(etag);
	});

	it('shows no live board once the season is in review', async () => {
		t.db.update(season).set({ status: 'review' }).where(eq(season.id, SEASON_ID)).run();
		const body = await get().json();
		expect(body.live).toBeNull();
		expect(body.official.rows.length).toBeGreaterThan(0);
	});

	it('answers an empty database without failing', async () => {
		t.db.$client.exec(
			'DELETE FROM season_live; DELETE FROM season_standing; DELETE FROM tournament_result; DELETE FROM tournament; DELETE FROM season_participant; DELETE FROM season;'
		);
		const body = await get().json();
		expect(body).toMatchObject({ season: null, official: null, live: null });
	});

	it('is served by the route module with the same headers', async () => {
		process.env.DATABASE_PATH = t.file;
		const { GET } = await import('../../src/routes/api/live/standings/+server.ts');
		const request = new Request('https://x.test/api/live/standings?limit=2');
		const res = await GET({ url: new URL(request.url), request } as never);
		expect(res.headers.get('cache-control')).toBe(
			'public, s-maxage=5, stale-while-revalidate=10'
		);
		expect((await res.json()).official.rows).toHaveLength(2);
	});
});

describe('GET /api/season/status', () => {
	it('is never cached and carries the deadlines and the server clock', async () => {
		const res = seasonStatusResponse(t.db, NOW);
		expect(res.headers.get('cache-control')).toBe('no-store');
		expect(res.headers.get('set-cookie')).toBeNull();
		const body = await res.json();
		expect(body.serverNow).toBe(NOW);
		expect(body.season).toEqual({
			id: SEASON_ID,
			name: 'Season 1',
			status: 'live',
			startsAt: T0,
			endsAt: ENDS_AT,
			frozenAt: null,
			reviewEndsAt: null
		});
		expect(body.sync).toEqual({ available: true, state: 'disabled', stale: false });
	});

	it('reports staleness of the recompute from the sync health', async () => {
		t.db
			.insert(syncJob)
			.values({ name: 'standings_recompute', cadenceMs: 15_000, nextRunAt: 0 })
			.run();
		setJson(t.db, lastSuccessKey('standings_recompute'), NOW - 20_000, NOW);
		const fresh = await seasonStatusResponse(t.db, NOW).json();
		expect(fresh.sync).toMatchObject({ stale: false });
		const stale = await seasonStatusResponse(t.db, NOW + 60_000).json();
		expect(stale.sync).toMatchObject({ stale: true });
		const live = await get('', null, NOW + 120_000).json();
		expect(live.sync.stale).toBe(true);
	});

	it('is served by the route module', async () => {
		process.env.DATABASE_PATH = t.file;
		const { GET } = await import('../../src/routes/api/season/status/+server.ts');
		const res = await GET({} as never);
		expect(res.headers.get('cache-control')).toBe('no-store');
		expect((await res.json()).season.id).toBe(SEASON_ID);
	});
});
