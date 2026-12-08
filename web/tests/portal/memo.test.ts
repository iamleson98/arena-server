import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { seasonLive, user } from '../../src/lib/server/db/schema.ts';
import { getHome } from '../../src/lib/server/portal/home.ts';
import { Lru, memo } from '../../src/lib/server/portal/memo.ts';
import { liveOf } from '../../src/lib/server/portal/ranking.ts';
import { getStandings } from '../../src/lib/server/portal/standings.ts';
import { currentSeason, liveStandingsResponse } from '../../src/lib/server/standings/api.ts';
import { recomputeSeason, refreshLive } from '../../src/lib/server/standings/recompute.ts';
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
} from '../standings/world.ts';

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
afterEach(() => t.close());

describe('Lru', () => {
	it('keeps at most `max` entries and drops the least recently used first', () => {
		const lru = new Lru<number>(3);
		lru.set('a', 1, 0);
		lru.set('b', 2, 0);
		lru.set('c', 3, 0);
		lru.get('a');
		lru.set('d', 4, 0);
		expect(lru.size).toBe(3);
		expect(lru.get('b')).toBeUndefined();
		expect(lru.get('a')?.value).toBe(1);
		expect(lru.get('d')?.value).toBe(4);
	});
});

describe('memo', () => {
	it('builds once per key, rebuilds past the TTL or after a clock step back', () => {
		let builds = 0;
		const build = () => ++builds;
		const at = (now: number) => memo(t.db, 'test', 'k', build, { now, ttlMs: 1000 });
		expect(at(10_000)).toBe(1);
		expect(at(10_999)).toBe(1);
		expect(at(11_000)).toBe(2);
		expect(at(5_000)).toBe(3);
		expect(memo(t.db, 'test', 'other', build)).toBe(4);
		expect(memo(t.db, 'test', 'other', build)).toBe(4);
	});
});

describe('liveOf', () => {
	it('parses the projection once per computed_at and follows a new one', () => {
		const row = currentSeason(t.db)!;
		const first = liveOf(t.db, row);
		expect(first).toBeDefined();
		expect(liveOf(t.db, row)).toBe(first);
		refreshLive(t.db, SEASON_ID, NOW - 1000);
		const next = liveOf(t.db, row);
		expect(next).not.toBe(first);
		expect(next?.computedAt).toBe(
			t.db.select().from(seasonLive).where(eq(seasonLive.seasonId, SEASON_ID)).get()
				?.computedAt
		);
	});
});

describe('liveStandingsResponse', () => {
	const get = (ifNoneMatch: string | null, now: number) =>
		liveStandingsResponse(
			t.db,
			new URL('https://x.test/api/live/standings?limit=5'),
			ifNoneMatch,
			now
		);

	it('answers 304 from the memo and a fresh body once the projection moves', async () => {
		const first = get(null, NOW);
		const etag = first.headers.get('etag')!;
		const body = (await first.json()) as { serverNow: number; age: { live: number } };
		expect(body.serverNow).toBe(NOW);
		expect(body.age.live).toBe(3000);
		expect(get(etag, NOW + 1000).status).toBe(304);
		// the ages count from the request, the data stays the memoised one
		const later = (await get(null, NOW + 1000).json()) as { age: { live: number } };
		expect(later.age.live).toBe(4000);
		refreshLive(t.db, SEASON_ID, NOW + 1500);
		const moved = get(etag, NOW + 2000);
		expect(moved.status).toBe(200);
		expect(moved.headers.get('etag')).not.toBe(etag);
	});

	it('shows a renamed player within the TTL, not forever', async () => {
		const names = async (now: number) =>
			(
				(await get(null, now).json()) as { official: { rows: { name: string }[] } }
			).official.rows.map((r) => r.name);
		const before = await names(NOW);
		const first = users.find((id) => before.includes(`U${String(id).padStart(2, '0')}`))!;
		t.db.update(user).set({ displayName: 'Renamed' }).where(eq(user.id, first)).run();
		expect(await names(NOW + 1000)).toEqual(before);
		expect(await names(NOW + 6000)).toContain('Renamed');
	});
});

describe('getHome and getStandings', () => {
	it('serve the memo within a second with the request time, and rebuild on a new standings revision', () => {
		const home = getHome(t.db, NOW);
		const again = getHome(t.db, NOW + 500);
		expect(again.serverNow).toBe(NOW + 500);
		expect(again.topRows).toBe(home.topRows);
		const standings = getStandings(t.db, {}, NOW);
		expect(getStandings(t.db, {}, NOW + 500).rows).toBe(standings.rows);
		// a filter or another page is never memoised
		expect(getStandings(t.db, { q: 'u0' }, NOW + 500).rows).not.toBe(standings.rows);
		recomputeSeason(t.db, SEASON_ID, NOW + 600);
		expect(getHome(t.db, NOW + 700).topRows).not.toBe(home.topRows);
		expect(getStandings(t.db, {}, NOW + 700).rows).not.toBe(standings.rows);
	});
});
