import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { asc, eq } from 'drizzle-orm';
import {
	auditLog,
	ratingHistorySnapshot,
	seasonLive,
	seasonParticipant,
	seasonStanding,
	user
} from '../../src/lib/server/db/schema.ts';
import { loadSeason } from '../../src/lib/server/standings/loader.ts';
import { disqualify } from '../../src/lib/server/standings/service.ts';
import { recomputeSeason, refreshLive } from '../../src/lib/server/standings/recompute.ts';
import { independentStandings } from './independent.ts';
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

let t: TestDb;
let users: string[];
beforeEach(() => {
	t = tempDb();
	users = seedSeason(t.db);
});
afterEach(() => t.close());

const stored = () =>
	t.db
		.select()
		.from(seasonStanding)
		.where(eq(seasonStanding.seasonId, SEASON_ID))
		.orderBy(asc(seasonStanding.rank))
		.all();

function expectMatchesReference() {
	const reference = independentStandings(t.db, SEASON_ID);
	const rows = stored();
	expect(new Map(rows.map((r) => [r.userId, r.points]))).toEqual(
		new Map(reference.map((r) => [r.userId, r.points]))
	);
	expect(rows.map((r) => r.points)).toEqual(reference.map((r) => r.points));
	return rows;
}

describe('loader predicates', () => {
	it('loads portal tournaments of the season that start before ends_at, with the scoring predicate', () => {
		addTournament(t.db, 'ok', { startsAt: T0 + 10 * DAY });
		addTournament(t.db, 'manual', { startsAt: T0 + 11 * DAY, createdByPortal: false });
		addTournament(t.db, 'other-season', { startsAt: T0 + 12 * DAY, seasonId: null });
		addTournament(t.db, 'after-end', { startsAt: ENDS_AT, status: 'created' });
		addTournament(t.db, 'frozen', { startsAt: T0 + 13 * DAY, fieldSize: 42 });
		addResults(t.db, 'ok', users);
		addResults(t.db, 'frozen', users, { final: false });
		const loaded = loadSeason(t.db, SEASON_ID)!;
		expect(loaded.input.tournaments.map((x) => x.id).sort()).toEqual(['frozen', 'ok']);
		const byId = new Map(loaded.input.tournaments.map((x) => [x.id, x]));
		expect(byId.get('ok')?.finalized).toBe(true);
		expect(byId.get('frozen')?.finalized).toBe(false);
		expect(byId.get('frozen')?.fieldOverride).toBe(42);
		expect(loaded.input.results.every((r) => ['ok', 'frozen'].includes(r.tournamentId))).toBe(
			true
		);
	});

	it('maps games_played: unknown counts, zero and absent do not', () => {
		addTournament(t.db, 'a', { startsAt: T0 + 10 * DAY });
		addResults(t.db, 'a', ['u01'], { gamesPlayed: null });
		addResults(t.db, 'a', [], {});
		t.db.$client
			.prepare(
				`INSERT INTO tournament_result (tournament_id, user_id, lichess_rank, fetched_at, final, games_played, absent)
				 VALUES ('a','u02',2,1,1,0,0),('a','u03',3,1,1,4,1),('a','u04',4,1,1,3,0)`
			)
			.run();
		const played = new Map(
			loadSeason(t.db, SEASON_ID)!.input.results.map((r) => [r.userId, r.played])
		);
		expect(played).toEqual(
			new Map([
				['u01', true],
				['u02', false],
				['u03', false],
				['u04', true]
			])
		);
	});

	it('builds participants with flags and the rating snapshot as a point at the season start', () => {
		t.db.update(user).set({ tosViolation: true }).where(eq(user.lichessId, 'u03')).run();
		t.db
			.insert(ratingHistorySnapshot)
			.values({
				id: 'r1',
				seasonId: SEASON_ID,
				userId: 'u01',
				perf: 'blitz',
				peakRating: 1850,
				sourceHash: 'x',
				fetchedAt: T0
			})
			.run();
		const loaded = loadSeason(t.db, SEASON_ID)!;
		const p = new Map(loaded.input.participants.map((x) => [x.userId, x]));
		expect(p.get('u03')?.tosViolation).toBe(true);
		expect(p.get('u01')?.ratingHistory).toEqual([{ perf: 'blitz', at: T0, rating: 1850 }]);
		expect(loaded.config.perfScope).toEqual(['blitz']);
		expect(loaded.config.minField).toBe(3);
	});
});

describe('recompute', () => {
	it('equals an independent recomputation from the raw rows, also after a disqualification', () => {
		seedRace(t.db, users);
		expect(recomputeSeason(t.db, SEASON_ID, T0).ok).toBe(true);
		const before = expectMatchesReference();
		expect(before).toHaveLength(10);

		const top = before[0]!.userId;
		expect(disqualify(t.db, SEASON_ID, top, 'engine use', 'owner', T0 + 1).ok).toBe(true);
		const after = expectMatchesReference();
		expect(after.map((r) => r.userId)).not.toContain(top);
		expect(after).toHaveLength(9);
	});

	it('also follows a Lichess flag (tosViolation) the same way as the reference', () => {
		seedRace(t.db, users);
		t.db.update(user).set({ tosViolation: true }).where(eq(user.lichessId, 'u05')).run();
		recomputeSeason(t.db, SEASON_ID, T0);
		expectMatchesReference();
	});

	it('replaces the season rows in one go: a disqualified player old row disappears', () => {
		seedRace(t.db, users);
		recomputeSeason(t.db, SEASON_ID, T0);
		expect(stored().some((r) => r.userId === 'u04')).toBe(true);
		t.db
			.update(seasonParticipant)
			.set({ status: 'dq' })
			.where(eq(seasonParticipant.userId, 'u04'))
			.run();
		recomputeSeason(t.db, SEASON_ID, T0 + 5);
		const rows = stored();
		expect(rows.some((r) => r.userId === 'u04')).toBe(false);
		expect(new Set(rows.map((r) => r.computedAt))).toEqual(new Set([T0 + 5]));
	});

	it('is atomic: a failing write leaves the previous table', () => {
		seedRace(t.db, users);
		recomputeSeason(t.db, SEASON_ID, T0);
		const before = stored();
		expect(() =>
			t.db.transaction((tx) => {
				recomputeSeason(tx, SEASON_ID, T0 + 9);
				throw new Error('boom');
			})
		).toThrow('boom');
		expect(stored()).toEqual(before);
	});

	it('audits the podium diff in review, and only when the podium moves', () => {
		t.db.update(seasonParticipant).set({ status: 'active' }).run();
		t.db.$client.prepare("UPDATE season SET status = 'review'").run();
		seedRace(t.db, users);
		const audits = () =>
			t.db
				.select()
				.from(auditLog)
				.where(eq(auditLog.action, 'podium.provisional_changed'))
				.all();
		const first = recomputeSeason(t.db, SEASON_ID, T0, 'sys');
		expect(first.ok && first.podiumChanged).toBe(true);
		expect(audits()).toHaveLength(1);
		const again = recomputeSeason(t.db, SEASON_ID, T0 + 1, 'sys');
		expect(again.ok && again.podiumChanged).toBe(false);
		expect(audits()).toHaveLength(1);
		const winner = stored()[0]!.userId;
		disqualify(t.db, SEASON_ID, winner, 'cheat', 'owner', T0 + 2);
		expect(audits()).toHaveLength(2);
	});
});

describe('live projection', () => {
	it('writes season_live only and never touches season_standing', () => {
		seedRace(t.db, users, 3);
		addTournament(t.db, 'running', { startsAt: T0 + 70 * DAY, status: 'started' });
		addResults(t.db, 'running', [...users].reverse(), {
			final: false,
			fetchedAt: T0 + 70 * DAY
		});
		recomputeSeason(t.db, SEASON_ID, T0);
		const official = stored();

		const payload = refreshLive(t.db, SEASON_ID, T0 + 70 * DAY + 1000)!;
		expect(stored()).toEqual(official);
		const live = t.db.select().from(seasonLive).get()!;
		expect(live.computedAt).toBe(T0 + 70 * DAY + 1000);
		expect(payload.provisionalTournamentIds).toEqual(['running']);
		expect(payload.sourceAt).toBe(T0 + 70 * DAY);
		expect(payload.rows.some((r) => r.provisional)).toBe(true);
		// the running board changed the projection but never the official numbers
		const leader = payload.rows[0]!;
		expect(leader.pointsIfEndedNowNum).toBeGreaterThan(leader.officialPointsNum - 1);
		for (const r of payload.rows) {
			const base = official.find((o) => o.userId === r.userId);
			expect(r.officialPointsNum).toBe(Math.round((base?.points ?? 0) * payload.pointsDen));
		}
	});
});
