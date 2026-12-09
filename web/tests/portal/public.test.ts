import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
	announcement,
	rulesVersion,
	season,
	sponsor,
	trophy
} from '../../src/lib/server/db/schema.ts';
import {
	getChampions,
	getHome,
	getPlayerSeason,
	getRules,
	getSeasonBanner,
	getStandings
} from '../../src/lib/server/portal/index.ts';
import { listActive } from '../../src/lib/server/participation/announcements.ts';
import { independentStandings } from '../standings/independent.ts';
import { addTournament, tempDb, type TestDb } from '../standings/world.ts';
import {
	DAY,
	NOW,
	SEASON_ID,
	T0,
	addRunning,
	expectJsonSafe,
	liveWorld,
	nameOf
} from './helpers.ts';

let t: TestDb;
beforeEach(() => {
	t = tempDb();
});
afterEach(() => t.close());

const setStatus = (status: string, extra = '') =>
	t.db.$client.prepare(`UPDATE season SET status = ?${extra}`).run(status);

describe('getSeasonBanner', () => {
	it('has no season before the first one', () => {
		expect(getSeasonBanner(t.db, NOW)).toEqual({
			serverNow: NOW,
			season: null,
			progress: 0,
			countdown: null
		});
	});

	it.each([
		['scheduled', 'starts_in', T0],
		['live', 'ends_in', T0 + 84 * DAY],
		['review', 'results_in', T0 + 100 * DAY],
		['final', 'final', null]
	])('counts down in %s to the right instant', (status, label, target) => {
		liveWorld(t, 4, { status, reviewEndsAt: T0 + 100 * DAY });
		const banner = getSeasonBanner(t.db, NOW);
		expect(banner.countdown).toEqual({ label, target });
		expect(banner.season).toMatchObject({ id: SEASON_ID, status });
		expectJsonSafe(banner);
	});

	it('targets the closing cap while closing and clamps progress', () => {
		liveWorld(t, 4, { status: 'closing' });
		const closing = getSeasonBanner(t.db, NOW);
		expect(closing.countdown?.label).toBe('closing');
		expect(closing.countdown?.target).toBeGreaterThan(T0 + 84 * DAY);
		expect(getSeasonBanner(t.db, T0 - DAY).progress).toBe(0);
		expect(getSeasonBanner(t.db, T0 + 500 * DAY).progress).toBe(1);
		expect(getSeasonBanner(t.db, T0 + 42 * DAY).progress).toBeCloseTo(0.5, 5);
	});
});

describe('getHome', () => {
	it('shows the official top rows and podium before any live tournament', () => {
		const { users } = liveWorld(t);
		const home = getHome(t.db, NOW);
		expectJsonSafe(home);
		expect(home.topRows).toHaveLength(10);
		const reference = independentStandings(t.db, SEASON_ID);
		expect(home.topRows.map((r) => r.name)).toEqual(reference.map((r) => nameOf(r.userId)));
		expect(home.topRows.every((r) => !r.provisional && r.rankDelta === null)).toBe(true);
		expect(home.pointsDen).toBe(10_000);
		expect(home.podiumPreview).toMatchObject({ provisional: true, source: 'official' });
		expect(home.podiumPreview.places.map((p) => p.name)).toEqual(
			reference.slice(0, 3).map((r) => nameOf(r.userId))
		);
		expect(home.counts).toEqual({
			participants: users.length,
			upcoming: 0,
			running: 0,
			finished: 5
		});
		expect(home.data.standingsComputedAt).toBe(NOW - DAY);
	});

	it('shows the live projection with provisional flags and rank deltas, and the running tournament first', () => {
		const { users } = liveWorld(t);
		addTournament(t.db, 'soon', { startsAt: NOW + DAY, status: 'created' });
		addRunning(t.db, users);
		const home = getHome(t.db, NOW);
		expectJsonSafe(home);
		expect(home.podiumPreview.source).toBe('live');
		expect(home.topRows.some((r) => r.provisional)).toBe(true);
		for (const row of home.topRows) {
			expect(row.rankDelta).toBe((row.officialRank ?? NaN) - row.rank);
			expect(row.points).toBeCloseTo(row.pointsNum / 10_000, 9);
		}
		expect(home.nextTournaments.map((c) => [c.id, c.phase])).toEqual([
			['run1', 'running'],
			['soon', 'upcoming']
		]);
		expect(home.nextTournaments[0]).toMatchObject({
			playersCount: 10,
			lichessUrl: 'https://lichess.org/tournament/run1',
			scores: true
		});
		expect(home.counts).toMatchObject({ running: 1, upcoming: 1 });
	});

	it('carries sponsors, announcements and previous champions', () => {
		const { users } = liveWorld(t, 6);
		t.db
			.insert(sponsor)
			.values({
				id: 'sp1',
				name: 'Học Vui',
				tier: 'title',
				linkUrl: 'https://example.com',
				createdAt: T0,
				amount: 5_000_000,
				showAmount: false
			})
			.run();
		t.db
			.insert(announcement)
			.values({
				id: 'a1',
				textVi: 'xin chào',
				textEn: 'hello',
				startsAt: NOW - 1000,
				authorId: 'admin',
				createdAt: NOW - 1000
			})
			.run();
		t.db
			.insert(season)
			.values({
				id: 'old',
				name: 'Season 0',
				perfs: ['blitz'],
				startsAt: T0 - 200 * DAY,
				endsAt: T0 - 100 * DAY,
				status: 'final',
				config: {},
				createdAt: T0 - 201 * DAY
			})
			.run();
		t.db
			.insert(trophy)
			.values([
				{
					id: 'tr1',
					seasonId: 'old',
					userId: users[0]!,
					rank: 1,
					awardedAt: T0 - 90 * DAY
				},
				{
					id: 'tr2',
					seasonId: 'old',
					userId: users[1]!,
					rank: 2,
					awardedAt: T0 - 90 * DAY
				},
				{
					id: 'tr3',
					seasonId: 'old',
					userId: users[2]!,
					rank: 3,
					awardedAt: T0 - 90 * DAY,
					revokedAt: T0 - 80 * DAY
				}
			])
			.run();
		const home = getHome(t.db, NOW);
		expectJsonSafe(home);
		expect(home.sponsors.title.map((s) => s.id)).toEqual(['sp1']);
		expect(home.sponsors.title[0]).not.toHaveProperty('amount');
		// the announcement reaches every page through the layout's shell, not the home model
		expect(home).not.toHaveProperty('announcements');
		expect(listActive(t.db, NOW).map((a) => a.id)).toEqual(['a1']);
		expect(home.champions).toHaveLength(1);
		expect(home.champions[0]).toMatchObject({ seasonId: 'old', seasonName: 'Season 0' });
		expect(home.champions[0]!.places.map((p) => [p.rank, p.name])).toEqual([
			[1, nameOf(users[0]!)],
			[2, nameOf(users[1]!)]
		]);
		expect(getChampions(t.db, NOW).seasons).toEqual(home.champions);
	});

	it('uses the final trophies for a final season and is empty without a season', () => {
		expect(getHome(t.db, NOW)).toMatchObject({
			pointsDen: null,
			topRows: [],
			nextTournaments: [],
			podiumPreview: { source: 'none', places: [] }
		});
		const { users } = liveWorld(t, 6);
		setStatus('final');
		t.db
			.insert(trophy)
			.values({ id: 'x', seasonId: SEASON_ID, userId: users[3]!, rank: 1, awardedAt: NOW })
			.run();
		const home = getHome(t.db, NOW);
		expect(home.podiumPreview).toMatchObject({ provisional: false, source: 'final' });
		expect(home.podiumPreview.places.map((p) => [p.place, p.name])).toEqual([
			[1, nameOf(users[3]!)]
		]);
	});
});

describe('getStandings', () => {
	it('pages the official rows, clamps the page size and matches the independent reference', () => {
		const { users } = liveWorld(t, 30);
		const reference = independentStandings(t.db, SEASON_ID);
		const first = getStandings(t.db, { pageSize: 500 }, NOW);
		expectJsonSafe(first);
		expect(first.paging).toEqual({ page: 1, pageSize: 100, total: 30 });
		expect(first.rows.map((r) => r.rank)).toEqual(Array.from({ length: 30 }, (_, i) => i + 1));
		for (const row of first.rows) {
			expect(row.points).toBeCloseTo(
				reference.find((r) => nameOf(r.userId) === row.name)!.points,
				9
			);
		}
		const second = getStandings(t.db, { page: 2, pageSize: 12 }, NOW);
		expect(second.rows.map((r) => r.rank)).toEqual(
			Array.from({ length: 12 }, (_, i) => 13 + i)
		);
		expect(first.rows[0]).toMatchObject({ countedCount: 5, projection: null });
		expect(first.rows.every((r) => r.pointsNum === Math.round(r.points * 10_000))).toBe(true);
		expect(users).toHaveLength(30);
	});

	it('searches usernames case-insensitively and adds the projection columns', () => {
		const { users } = liveWorld(t, 10);
		addRunning(t.db, users);
		const found = getStandings(t.db, { q: ' u03 ' }, NOW);
		expect(found.rows.map((r) => r.name)).toEqual(['U03']);
		expect(found.paging.total).toBe(1);
		const all = getStandings(t.db, {}, NOW);
		expect(all.live).toMatchObject({ provisionalTournamentIds: ['run1'] });
		expect(all.rows.every((r) => r.projection !== null)).toBe(true);
		expect(all.rows.some((r) => r.projection?.provisional)).toBe(true);
		expect(all.data.liveComputedAt).toBe(NOW);
		expectJsonSafe(all);
	});

	it('has an empty model without a season or before the first computation', () => {
		expect(getStandings(t.db, {}, NOW)).toMatchObject({ season: null, rows: [] });
	});
});

describe('getPlayerSeason', () => {
	it('shows an active participant by display name with rank and results per tournament', () => {
		liveWorld(t, 10);
		const player = getPlayerSeason(t.db, 'U03', NOW)!;
		expectJsonSafe(player);
		expect(player).toMatchObject({ name: 'U03', joinedAt: expect.any(Number) });
		expect(player.season).toMatchObject({
			seasonId: SEASON_ID,
			rank: expect.any(Number),
			countedCount: 5
		});
		expect(player.season!.results).toHaveLength(5);
		expect(player.season!.results[0]).toMatchObject({ counted: true, name: 't1' });
		const reference = independentStandings(t.db, SEASON_ID).find((r) => r.userId === 3)!;
		expect(player.season!.points).toBeCloseTo(reference.points, 9);
	});

	it('matches the display name case-insensitively and ignores surrounding spaces', () => {
		liveWorld(t, 4);
		for (const name of ['u03', 'U03', ' u03 ']) {
			expect(getPlayerSeason(t.db, name, NOW)?.name, name).toBe('U03');
		}
	});

	it('never exposes a user id', () => {
		liveWorld(t, 4);
		const player = getPlayerSeason(t.db, 'U02', NOW)!;
		expect(player).not.toHaveProperty('userId');
		expect(player).not.toHaveProperty('id');
		expect(JSON.stringify(player)).not.toMatch(/"userId"/);
	});

	it('is null for unknown names and for everyone who is not a participant or a trophy holder', () => {
		const { users } = liveWorld(t, 6);
		t.db.$client
			.prepare(
				"UPDATE season_participant SET status = 'dq', reason = 'engine' WHERE user_id = 1"
			)
			.run();
		t.db.$client
			.prepare("UPDATE season_participant SET status = 'pending' WHERE user_id = 2")
			.run();
		t.db.$client
			.prepare("UPDATE season_participant SET status = 'removed' WHERE user_id = 3")
			.run();
		for (const name of ['U01', 'U02', 'U03', 'ghost', '', 'x'.repeat(100)]) {
			expect(getPlayerSeason(t.db, name, NOW), name).toBeNull();
		}
		expect(getPlayerSeason(t.db, 'U04', NOW)).not.toBeNull();
		// A trophy holder keeps a public profile even when no longer a participant.
		t.db
			.insert(trophy)
			.values({ id: 'tr', seasonId: SEASON_ID, userId: 3, rank: 1, awardedAt: NOW })
			.run();
		const holder = getPlayerSeason(t.db, 'u03', NOW)!;
		expect(holder.trophies).toEqual([
			{ seasonId: SEASON_ID, seasonName: 'Season 1', rank: 1, shared: false, awardedAt: NOW }
		]);
		expect(holder.season).toBeNull();
		expect(users).toHaveLength(6);
	});
});

describe('getRules', () => {
	it('gives the version in force, a past one by name and the changelog, never a future one', () => {
		t.db
			.insert(rulesVersion)
			.values([
				{ version: 'v1', textVi: 'một', textEn: 'one', effectiveAt: T0 - 10 * DAY },
				{
					version: 'v2',
					textVi: 'hai',
					textEn: 'two',
					changelog: 'changed',
					effectiveAt: T0,
					material: true
				},
				{ version: 'v3', textVi: 'ba', textEn: 'three', effectiveAt: NOW + DAY }
			])
			.run();
		const rules = getRules(t.db, undefined, NOW);
		expectJsonSafe(rules);
		expect(rules.current?.version).toBe('v2');
		expect(rules.selected?.version).toBe('v2');
		expect(rules.versions.map((v) => v.version)).toEqual(['v2', 'v1']);
		expect(getRules(t.db, 'v1', NOW).selected?.textEn).toBe('one');
		expect(getRules(t.db, 'v3', NOW).selected).toBeNull();
		expect(getRules(t.db, undefined, T0 - 20 * DAY)).toMatchObject({
			current: null,
			selected: null
		});
	});
});
