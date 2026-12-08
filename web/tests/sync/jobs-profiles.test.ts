import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import {
	flagReport,
	ratingHistorySnapshot,
	season,
	seasonParticipant,
	seasonStanding,
	tournamentResult,
	user
} from '../../src/lib/server/db/schema.ts';
import { ratingHistoryJob, peakSince } from '../../src/lib/server/sync/jobs/ratingHistory.ts';
import { tournamentFinalizeJob } from '../../src/lib/server/sync/jobs/tournamentFinalize.ts';
import { tournamentsDiscoverJob } from '../../src/lib/server/sync/jobs/tournamentsDiscover.ts';
import {
	flagRecomputeKey,
	ratingsOf,
	userProfilesJob,
	userProfilesTopJob
} from '../../src/lib/server/sync/jobs/userProfiles.ts';
import { joinSeason, ratingSnapshot } from '../../src/lib/server/participation/index.ts';
import { ensureUsers } from '../../src/lib/server/sync/mirror.ts';
import { getState } from '../../src/lib/server/sync/state.ts';
import { createHarness, seedSeason, SEASON_ID, type Harness } from './harness.ts';

let h: Harness;
beforeEach(async () => {
	h = await createHarness();
	seedSeason(h.db);
});
afterEach(async () => {
	await h.close();
});

const usersCalls = () => h.mock.requests.filter((r) => r.path === '/api/users');

describe('user_profiles', () => {
	it('updates flags, creation date and ratings in one batch and is idempotent', async () => {
		expect((await h.run(userProfilesJob)).items).toBe(4);
		expect(usersCalls()).toHaveLength(1);
		const alice = h.db.select().from(user).where(eq(user.lichessId, 'alice')).get()!;
		expect(alice).toMatchObject({
			title: 'FM',
			createdAtLichess: Date.UTC(2020, 0, 1),
			disabled: false,
			tosViolation: false,
			lastProfileSyncAt: h.clock.now
		});
		expect(alice.ratings).toEqual({
			blitz: 1700,
			rapid: 1620,
			storm: 0,
			ratedGames: 620,
			'peak90.blitz': 1700,
			'peak90.rapid': 1622
		});
		expect(alice.ratingsSyncedAt).toBe(h.clock.now);
		const rows = h.db.select().from(user).orderBy(user.lichessId).all();
		await h.run(userProfilesJob);
		expect(h.db.select().from(user).orderBy(user.lichessId).all()).toEqual(rows);
	});

	it('sends at most 300 ids per call', async () => {
		const ids = Array.from({ length: 650 }, (_, i) => `player${i}`);
		ensureUsers(
			h.db,
			ids.map((id) => ({ id, username: id })),
			h.clock.now
		);
		for (const userId of ids) {
			h.db
				.insert(seasonParticipant)
				.values({ seasonId: SEASON_ID, userId, joinedAt: 1, status: 'active' })
				.run();
		}
		await h.run(userProfilesJob);
		const sizes = usersCalls().map((r) => r.body.split(',').length);
		expect(sizes.sort((a, b) => a - b)).toEqual([54, 300, 300]);
		expect(usersCalls().every((r) => r.userAgent?.startsWith('chess-arena-tests'))).toBe(true);
	});

	it('flags a cheater whose account is closed after the tournament ended, without removing them', async () => {
		await h.run(tournamentsDiscoverJob);
		await h.run(tournamentFinalizeJob);
		h.mock.profile('dave').tosViolation = true;
		h.mock.profile('carol').disabled = true;
		h.clock.now += 3_600_000;
		await h.run(userProfilesJob);
		const flags = h.db.select().from(flagReport).orderBy(flagReport.id).all();
		expect(flags.map((f) => [f.userId, f.status, f.createdBy])).toEqual([
			['carol', 'open', 'sync'],
			['dave', 'open', 'sync']
		]);
		expect(h.db.select().from(user).where(eq(user.lichessId, 'dave')).get()?.tosViolation).toBe(
			true
		);
		const participant = h.db
			.select()
			.from(seasonParticipant)
			.where(eq(seasonParticipant.userId, 'dave'))
			.get();
		expect(participant?.status).toBe('active');
		expect(
			h.db.select().from(tournamentResult).where(eq(tournamentResult.userId, 'dave')).all()
				.length
		).toBeGreaterThan(0);
		expect(getState(h.db, flagRecomputeKey('dave'))).toBeDefined();
		await h.run(userProfilesJob);
		expect(h.db.select().from(flagReport).all()).toHaveLength(2);
	});

	it('opens a report for every requested id Lichess did not return (closed or erased account)', async () => {
		h.mock.data.profiles = h.mock.data.profiles.filter(
			(p) => p.id !== 'carol' && p.id !== 'dave'
		);
		await h.run(userProfilesJob);
		const flags = h.db.select().from(flagReport).orderBy(flagReport.id).all();
		expect(flags.map((f) => [f.id, f.userId, f.status])).toEqual([
			[`sync:${SEASON_ID}:carol:missing`, 'carol', 'open'],
			[`sync:${SEASON_ID}:dave:missing`, 'dave', 'open']
		]);
		expect(
			h.db
				.select()
				.from(seasonParticipant)
				.all()
				.every((p) => p.status === 'active')
		).toBe(true);
		await h.run(userProfilesJob);
		expect(h.db.select().from(flagReport).all()).toHaveLength(2);
	});

	it('opens no missing report when part of the answer was unparseable', async () => {
		(h.mock.data.profiles[0] as unknown as Record<string, unknown>).username = undefined;
		await h.run(userProfilesJob);
		expect(h.db.select().from(flagReport).all()).toHaveLength(0);
	});

	it('refreshes only the top 30 in the fast job', async () => {
		h.db.update(season).set({ status: 'review' }).run();
		h.db
			.insert(seasonStanding)
			.values([
				{
					seasonId: SEASON_ID,
					userId: 'alice',
					points: 10,
					breakdown: [],
					rank: 1,
					computedAt: 1
				},
				{
					seasonId: SEASON_ID,
					userId: 'bob',
					points: 5,
					breakdown: [],
					rank: 31,
					computedAt: 1
				}
			])
			.run();
		expect((await h.run(userProfilesTopJob)).items).toBe(1);
		expect(usersCalls()[0]?.body).toBe('alice');
	});
});

describe('rating_history', () => {
	it('snapshots the peak since the season start for players in a capped bracket', async () => {
		await h.run(tournamentsDiscoverJob);
		await h.run(tournamentFinalizeJob);
		expect((await h.run(ratingHistoryJob)).items).toBe(4);
		const rows = h.db
			.select()
			.from(ratingHistorySnapshot)
			.orderBy(ratingHistorySnapshot.userId)
			.all();
		expect(rows.map((r) => [r.userId, r.perf, r.peakRating])).toEqual([
			['alice', 'blitz', 1750],
			['bob', 'blitz', 1760],
			['carol', 'blitz', 1770],
			['dave', 'blitz', 1780]
		]);
		expect((await h.run(ratingHistoryJob)).skipped).toBe(true);
		h.clock.now += 7 * 3_600_000;
		expect((await h.run(ratingHistoryJob)).items).toBe(4);
		expect(h.db.select().from(ratingHistorySnapshot).all()).toHaveLength(4);
	});
});

describe('ratingsOf', () => {
	const profile = (perfs: Record<string, object>) => ({
		id: 'x',
		username: 'X',
		perfs: perfs as never
	});

	it('sums only real game perfs and derives a 90-day peak lower bound', () => {
		const ratings = ratingsOf(
			profile({
				blitz: { games: 50, rating: 1500, prog: -40 },
				bullet: { games: 7, rating: 1400, prog: 12 },
				puzzle: { games: 900, rating: 2000, prog: 5 },
				storm: { games: 30, rating: 3000 }
			})
		);
		expect(ratings).toMatchObject({
			ratedGames: 57,
			blitz: 1500,
			'peak90.blitz': 1540,
			'peak90.bullet': 1400
		});
		expect(Object.keys(ratings).filter((k) => k.startsWith('peak90.'))).toEqual([
			'peak90.blitz',
			'peak90.bullet'
		]);
	});

	it('leaves the peak out (unknown) for a provisional perf or no games, and ratedGames without perfs', () => {
		expect(
			ratingsOf(
				profile({
					blitz: { games: 8, rating: 1500, prog: 0, prov: true },
					rapid: { games: 0, rating: 1500 }
				})
			)
		).toEqual({ blitz: 1500, rapid: 1500, ratedGames: 8 });
		expect(ratingsOf({ id: 'x', username: 'X' })).toEqual({});
	});

	it('takes the highest of the current rating, the trend and a recent snapshot', () => {
		const withSnapshot = ratingsOf(
			profile({ blitz: { games: 50, rating: 1500, prog: 10 } }),
			new Map([['blitz', 1800]])
		);
		expect(withSnapshot['peak90.blitz']).toBe(1800);
	});
});

describe('profile sync feeds the join decision', () => {
	it('stores the 90-day peak from a recent rating-history snapshot and lets a player join', async () => {
		h.db
			.insert(ratingHistorySnapshot)
			.values({
				id: 'snap',
				seasonId: SEASON_ID,
				userId: 'alice',
				perf: 'blitz',
				peakRating: 1950,
				sourceHash: 'h',
				fetchedAt: h.clock.now
			})
			.run();
		await h.run(userProfilesJob);
		const alice = h.db.select().from(user).where(eq(user.lichessId, 'alice')).get()!;
		expect(alice.ratings?.['peak90.blitz']).toBe(1950);
		expect(ratingSnapshot(alice.ratings, ['blitz'])).toMatchObject({
			ratingPeak90: 1950,
			band: '1600-1999',
			bandProvisional: false
		});
		h.db.delete(seasonParticipant).where(eq(seasonParticipant.userId, 'alice')).run();
		const result = joinSeason(h.db, { seasonId: SEASON_ID, userId: 'alice' }, h.clock.now);
		expect(result).not.toMatchObject({ error: 'not_eligible' });
		expect(JSON.stringify(result)).not.toContain('rated_games_unknown');
	});
});

describe('peakSince', () => {
	const since = Date.UTC(2026, 9, 18);
	const history = [
		{
			name: 'Blitz',
			points: [
				[2026, 8, 1, 1900],
				[2026, 9, 20, 1750],
				[2026, 10, 1, 1700]
			] as [number, number, number, number][]
		}
	];

	it('counts the rating held at the start, not older peaks', () => {
		expect(peakSince(history, 'blitz', since)?.peak).toBe(1900);
		expect(peakSince(history, 'blitz', Date.UTC(2026, 9, 21))?.peak).toBe(1750);
	});

	it('is undefined for an unknown perf or no data', () => {
		expect(peakSince(history, 'rapid', since)).toBeUndefined();
		expect(peakSince([{ name: 'Blitz', points: [] }], 'blitz', since)).toBeUndefined();
	});

	it('hashes the same points identically', () => {
		expect(peakSince(history, 'Blitz', since)?.hash).toBe(
			peakSince(history, 'blitz', since)?.hash
		);
	});
});
