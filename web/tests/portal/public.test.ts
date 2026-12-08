import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
	announcement,
	rulesVersion,
	season,
	seasonParticipant,
	sponsor,
	trophy,
	tournament,
	user
} from '../../src/lib/server/db/schema.ts';
import { bandStandings } from '../../src/lib/server/season/index.ts';
import {
	getChampions,
	getHome,
	getPlayer,
	getRules,
	getSeasonBanner,
	getStandings,
	getTournament,
	getTournamentList
} from '../../src/lib/server/portal/index.ts';
import { loadSeason } from '../../src/lib/server/standings/loader.ts';
import { scoreLoaded } from '../../src/lib/server/standings/recompute.ts';
import { independentStandings } from '../standings/independent.ts';
import {
	addFinalSnapshot,
	addResults,
	addTournament,
	tempDb,
	type TestDb
} from '../standings/world.ts';
import { DAY, NOW, SEASON_ID, T0, addRunning, expectJsonSafe, liveWorld } from './helpers.ts';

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
		expect(home.topRows.map((r) => r.userId)).toEqual(reference.map((r) => r.userId));
		expect(home.topRows.every((r) => !r.provisional && r.rankDelta === null)).toBe(true);
		expect(home.pointsDen).toBe(10_000);
		expect(home.podiumPreview).toMatchObject({ provisional: true, source: 'official' });
		expect(home.podiumPreview.places.map((p) => p.userId)).toEqual(
			reference.slice(0, 3).map((r) => r.userId)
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
				teamId: 'team',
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
		expect(home.announcements.map((a) => a.id)).toEqual(['a1']);
		expect(home.champions).toHaveLength(1);
		expect(home.champions[0]).toMatchObject({ seasonId: 'old', seasonName: 'Season 0' });
		expect(home.champions[0]!.places.map((p) => [p.rank, p.userId])).toEqual([
			[1, users[0]],
			[2, users[1]]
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
		expect(home.podiumPreview.places.map((p) => [p.place, p.userId])).toEqual([[1, users[3]]]);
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
				reference.find((r) => r.userId === row.userId)!.points,
				9
			);
		}
		const second = getStandings(t.db, { page: 2, pageSize: 12 }, NOW);
		expect(second.rows.map((r) => r.rank)).toEqual(
			Array.from({ length: 12 }, (_, i) => 13 + i)
		);
		expect(first.rows[0]).toMatchObject({
			countedCount: 5,
			projection: null,
			band: expect.any(String)
		});
		expect(first.rows.every((r) => r.pointsNum === Math.round(r.points * 10_000))).toBe(true);
		expect(users).toHaveLength(30);
	});

	it('ranks inside a band like bandStandings and keeps the overall rank', () => {
		liveWorld(t, 20);
		const loaded = loadSeason(t.db, SEASON_ID)!;
		const scored = scoreLoaded(loaded);
		if (!scored.ok) throw new Error('scoring failed');
		const participants = t.db
			.select()
			.from(seasonParticipant)
			.all()
			.map((p) => ({ userId: p.userId, band: p.band }));
		const expected = bandStandings(scored.value, participants, '1200-1599');
		const got = getStandings(t.db, { band: '1200-1599' }, NOW);
		expect(got.rows.map((r) => [r.userId, r.bandRank])).toEqual(
			expected.map((r) => [r.userId, r.rank])
		);
		expect(got.rows.map((r) => r.rank)).toEqual(
			scored.value.rows
				.filter((r) => expected.some((e) => e.userId === r.userId))
				.map((r) => r.rank)
		);
		expect(got.bands.map((b) => [b.key, b.count])).toEqual([
			['U1200', 0],
			['1200-1599', 10],
			['1600-1999', 10],
			['2000+', 0]
		]);
		// A search inside the band keeps the band rank, it is not renumbered.
		const target = expected[4]!;
		const search = getStandings(t.db, { band: '1200-1599', q: target.userId.slice(1) }, NOW);
		expect(search.rows.find((r) => r.userId === target.userId)?.bandRank).toBe(5);
	});

	it('searches usernames case-insensitively and adds the projection columns', () => {
		const { users } = liveWorld(t, 10);
		addRunning(t.db, users);
		const found = getStandings(t.db, { q: ' U03 ' }, NOW);
		expect(found.rows.map((r) => r.userId)).toEqual(['u03']);
		expect(found.paging.total).toBe(1);
		const all = getStandings(t.db, {}, NOW);
		expect(all.live).toMatchObject({ provisionalTournamentIds: ['run1'] });
		expect(all.rows.every((r) => r.projection !== null)).toBe(true);
		expect(all.rows.some((r) => r.projection?.provisional)).toBe(true);
		expect(all.data.liveComputedAt).toBe(NOW);
		expectJsonSafe(all);
	});

	it('has an empty model without a season or before the first computation', () => {
		expect(getStandings(t.db, {}, NOW)).toMatchObject({ season: null, rows: [], bands: [] });
	});
});

describe('tournaments', () => {
	it('lists by phase, perf and kind with counts and the right order', () => {
		const { users } = liveWorld(t, 6);
		addTournament(t.db, 'later', { startsAt: NOW + 2 * DAY, status: 'created' });
		addTournament(t.db, 'sooner', {
			startsAt: NOW + DAY,
			status: 'created',
			kind: 'swiss',
			perf: 'rapid'
		});
		addTournament(t.db, 'dead', { startsAt: NOW - 5 * DAY, status: 'cancelled' });
		addTournament(t.db, 'manual', { startsAt: NOW - 6 * DAY, createdByPortal: false });
		addRunning(t.db, users);
		const upcoming = getTournamentList(t.db, { status: 'upcoming' }, NOW);
		expectJsonSafe(upcoming);
		expect(upcoming.items.map((c) => c.id)).toEqual(['sooner', 'later']);
		expect(upcoming.counts).toEqual({ upcoming: 2, running: 1, finished: 6, cancelled: 1 });
		expect(upcoming.perfs).toEqual(['blitz', 'rapid']);
		expect(
			getTournamentList(t.db, { status: 'upcoming', kind: 'swiss' }, NOW).items
		).toHaveLength(1);
		expect(
			getTournamentList(t.db, { status: 'upcoming', perf: 'blitz' }, NOW).items.map(
				(c) => c.id
			)
		).toEqual(['later']);
		const finished = getTournamentList(t.db, { status: 'finished', pageSize: 3 }, NOW);
		expect(finished.items.map((c) => c.id)).toEqual(['t5', 'manual', 't4']);
		expect(finished.paging).toEqual({ page: 1, pageSize: 3, total: 6 });
		expect(
			getTournamentList(t.db, { status: 'cancelled' }, NOW).items.map((c) => c.id)
		).toEqual(['dead']);
		const manual = getTournamentList(
			t.db,
			{ status: 'finished', pageSize: 100 },
			NOW
		).items.find((c) => c.id === 'manual');
		expect(manual?.scores).toBe(false);
	});

	it('shows Lichess results as mirrored with the points each player earned', () => {
		const { users } = liveWorld(t, 12);
		const model = getTournament(t.db, 't2', { pageSize: 5 }, NOW)!;
		expectJsonSafe(model);
		expect(model.final).toBe(true);
		expect(model.paging).toEqual({ page: 1, pageSize: 5, total: 12 });
		expect(model.results.map((r) => r.rank)).toEqual([1, 2, 3, 4, 5]);
		expect(model.tournament).toMatchObject({
			id: 't2',
			clock: '3+0',
			endsAt: expect.any(Number)
		});
		const reference = independentStandings(t.db, SEASON_ID);
		for (const row of model.results) {
			const mine = reference.find((r) => r.userId === row.userId)!;
			expect(row.pointsNum).not.toBeNull();
			expect(row.counted).toBe(true);
			expect(row.points).toBeCloseTo(row.pointsNum! / 10_000, 9);
			expect(mine.points).toBeGreaterThan(0);
		}
		expect(model.results[0]).toMatchObject({ pointsNum: 250_000, points: 25 });
		expect(users).toHaveLength(12);
		expect(getTournament(t.db, model.tournament.lichessId, {}, NOW)?.tournament.id).toBe('t2');
		expect(getTournament(t.db, 'nope', {}, NOW)).toBeNull();
	});

	it('marks a running tournament provisional with no points yet, and names the conditions', () => {
		const { users } = liveWorld(t, 8);
		addRunning(t.db, users);
		t.db
			.update(tournament)
			.set({
				conditions: {
					teamMember: 'team',
					minAccountAgeInDays: 14,
					minRatedGames: 20,
					maxRating: { rating: 1800 },
					allowListed: true
				}
			})
			.run();
		const model = getTournament(t.db, 'run1', {}, NOW)!;
		expect(model.final).toBe(false);
		expect(model.results.every((r) => r.pointsNum === null && r.counted === null)).toBe(true);
		expect(model.resultsFetchedAt).toBe(NOW - 1000);
		expect(model.tournament.conditions.map((c) => c.key)).toEqual([
			'team_member',
			'allow_list',
			'min_account_age_days',
			'min_rated_games',
			'max_rating'
		]);
	});

	it('explains a result that did not count', () => {
		liveWorld(t, 10, { config: { bestN: 2 } });
		const reasons = new Set(
			['t1', 't2', 't3', 't4', 't5'].flatMap((id) =>
				getTournament(t.db, id, {}, NOW)!.results.flatMap((r) =>
					r.counted === false ? [r.notCountedReason] : []
				)
			)
		);
		expect([...reasons]).toEqual(['beyond_best_n']);
	});
});

describe('getPlayer', () => {
	it('shows an active participant with ratings, band, rank and results per tournament', () => {
		liveWorld(t, 10);
		t.db
			.update(user)
			.set({
				title: 'FM',
				ratings: {
					blitz: 1700,
					rapid: 1500,
					storm: 40,
					ratedGames: 900,
					'peak90.blitz': 1800
				}
			})
			.run();
		const player = getPlayer(t.db, 'U03', NOW)!;
		expectJsonSafe(player);
		expect(player).toMatchObject({
			userId: 'u03',
			username: 'U03',
			title: 'FM',
			lichessUrl: 'https://lichess.org/@/U03',
			ratings: [
				{ perf: 'blitz', rating: 1700 },
				{ perf: 'rapid', rating: 1500 }
			]
		});
		expect(player.season).toMatchObject({
			seasonId: SEASON_ID,
			band: '1600-1999',
			countedCount: 5
		});
		expect(player.season!.results).toHaveLength(5);
		expect(player.season!.results[0]).toMatchObject({ counted: true, name: 't1' });
		const reference = independentStandings(t.db, SEASON_ID).find((r) => r.userId === 'u03')!;
		expect(player.season!.points).toBeCloseTo(reference.points, 9);
		expect(getPlayer(t.db, 'u03', NOW)?.userId).toBe('u03');
	});

	it('is null for everyone who is not a participant or a trophy holder', () => {
		const { users } = liveWorld(t, 6);
		t.db.$client
			.prepare(
				"UPDATE season_participant SET status = 'dq', reason = 'engine' WHERE user_id = 'u01'"
			)
			.run();
		t.db.$client
			.prepare("UPDATE season_participant SET status = 'pending' WHERE user_id = 'u02'")
			.run();
		t.db.$client
			.prepare("UPDATE season_participant SET status = 'removed' WHERE user_id = 'u03'")
			.run();
		for (const id of ['u01', 'u02', 'u03', 'ghost', '', 'x'.repeat(100)]) {
			expect(getPlayer(t.db, id, NOW), id).toBeNull();
		}
		expect(getPlayer(t.db, 'u04', NOW)).not.toBeNull();
		// A trophy holder keeps a public profile even when no longer a participant.
		t.db
			.insert(trophy)
			.values({ id: 'tr', seasonId: SEASON_ID, userId: 'u03', rank: 1, awardedAt: NOW })
			.run();
		const holder = getPlayer(t.db, 'u03', NOW)!;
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

it('keeps a finished manual tournament out of the points but in the list', () => {
	liveWorld(t, 5);
	addTournament(t.db, 'manual2', { startsAt: T0 + 70 * DAY, createdByPortal: false });
	addResults(t.db, 'manual2', ['u01', 'u02']);
	addFinalSnapshot(t.db, 'manual2', T0 + 71 * DAY);
	const model = getTournament(t.db, 'manual2', {}, NOW)!;
	expect(model.tournament.scores).toBe(false);
	expect(model.results.every((r) => r.pointsNum === null)).toBe(true);
});
