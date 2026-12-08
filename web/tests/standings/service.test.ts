import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { and, asc, eq, isNull } from 'drizzle-orm';
import {
	auditLog,
	outbox,
	podiumWatch,
	season,
	seasonStanding,
	trophy,
	user
} from '../../src/lib/server/db/schema.ts';
import { GENESIS_HASH, audit } from '../../src/lib/server/standings/audit.ts';
import {
	disqualify,
	finaliseSeason,
	requestFreshResyncForReview,
	revokeTrophy
} from '../../src/lib/server/standings/service.ts';
import { listState } from '../../src/lib/server/sync/state.ts';
import {
	DAY,
	ENDS_AT,
	SEASON_ID,
	T0,
	addFinalSnapshot,
	addResults,
	addTournament,
	seedRace,
	seedSeason,
	tempDb,
	type TestDb
} from './world.ts';

const NOW = ENDS_AT + 30 * DAY;
let t: TestDb;
let users: string[];

/** A season in review, frozen, with a race whose re-syncs and profile checks are fresh. */
function review(options: { race?: boolean } = {}): void {
	t.db
		.update(season)
		.set({ status: 'review', frozenAt: ENDS_AT, reviewEndsAt: ENDS_AT + 7 * DAY })
		.where(eq(season.id, SEASON_ID))
		.run();
	if (options.race !== false) seedRace(t.db, users);
	for (const id of ['t1', 't2', 't3', 't4', 't5']) addFinalSnapshot(t.db, id, NOW - 600_000);
	t.db
		.update(user)
		.set({ lastProfileSyncAt: NOW - 300_000 })
		.run();
}

beforeEach(() => {
	t = tempDb();
	users = seedSeason(t.db);
});
afterEach(() => t.close());

const trophies = () =>
	t.db.select().from(trophy).where(isNull(trophy.revokedAt)).orderBy(asc(trophy.rank)).all();
const status = () => t.db.select().from(season).where(eq(season.id, SEASON_ID)).get()!.status;

describe('finaliseSeason', () => {
	it('is blocked outside review, and says why', () => {
		t.db.update(season).set({ status: 'closing' }).run();
		const out = finaliseSeason(t.db, SEASON_ID, 'owner', undefined, NOW);
		expect(out).toMatchObject({ kind: 'blocked' });
		expect(out.kind === 'blocked' && out.reasons).toContain('not_in_review');
		expect(trophies()).toHaveLength(0);
		expect(finaliseSeason(t.db, 'nope', 'owner', undefined, NOW)).toEqual({
			kind: 'unknown_season'
		});
	});

	it('is blocked while the review window runs, nothing is written', () => {
		review();
		const out = finaliseSeason(t.db, SEASON_ID, 'owner', undefined, ENDS_AT + DAY);
		expect(out.kind === 'blocked' && out.reasons).toContain('review_window_not_elapsed');
		expect(status()).toBe('review');
		expect(t.db.select().from(seasonStanding).all()).toHaveLength(0);
		expect(t.db.select().from(auditLog).all()).toHaveLength(0);
	});

	it('is blocked without a recent final re-sync, and requests one per scored tournament', () => {
		review();
		t.db.$client.prepare('DELETE FROM lichess_snapshot').run();
		for (const id of ['t1', 't2', 't3', 't4', 't5'])
			addFinalSnapshot(t.db, id, NOW - 2 * 3_600_000);
		const out = finaliseSeason(t.db, SEASON_ID, 'owner', undefined, NOW);
		expect(out).toMatchObject({ kind: 'blocked', resyncRequested: 5 });
		expect(out.kind === 'blocked' && out.reasons).toContain('final_resync_not_recent');
		expect(listState(t.db, 'resync_forced:')).toHaveLength(5);
		expect(status()).toBe('review');
	});

	it('is blocked until the top 20 profiles were re-checked within the hour', () => {
		review();
		t.db
			.update(user)
			.set({ lastProfileSyncAt: NOW - 2 * 3_600_000 })
			.run();
		const out = finaliseSeason(t.db, SEASON_ID, 'owner', undefined, NOW);
		expect(out.kind === 'blocked' && out.reasons).toContain('top_profiles_not_recent');
		t.db.update(user).set({ lastProfileSyncAt: null }).run();
		const missing = finaliseSeason(t.db, SEASON_ID, 'owner', undefined, NOW);
		expect(missing.kind === 'blocked' && missing.reasons).toContain('top_profiles_not_checked');
	});

	it('is blocked while a rating-capped result waits for its snapshot', () => {
		review({ race: false });
		addTournament(t.db, 'cap', { startsAt: T0 + 70 * DAY, bracketCap: 1800 });
		addResults(t.db, 'cap', users);
		addFinalSnapshot(t.db, 'cap', NOW - 600_000);
		const out = finaliseSeason(t.db, SEASON_ID, 'owner', undefined, NOW);
		expect(out.kind === 'blocked' && out.reasons).toContain('bracket_pending');
	});

	it('finalises exactly once: trophies, podium watch, audit, standings, purge', () => {
		review();
		const out = finaliseSeason(t.db, SEASON_ID, 'owner', undefined, NOW);
		expect(out.kind).toBe('ok');
		expect(status()).toBe('final');
		const rows = t.db.select().from(seasonStanding).orderBy(asc(seasonStanding.rank)).all();
		expect(rows).toHaveLength(10);
		const held = trophies();
		expect(held.map((x) => [x.rank, x.userId, x.shared])).toEqual(
			rows.slice(0, 3).map((r, i) => [i + 1, r.userId, false])
		);
		expect(t.db.select().from(podiumWatch).all()).toHaveLength(3);
		const entry = t.db
			.select()
			.from(auditLog)
			.where(eq(auditLog.action, 'season.finalise'))
			.all();
		expect(entry).toHaveLength(1);
		expect(entry[0]).toMatchObject({ actor: 'owner', target: SEASON_ID });
		expect(
			t.db
				.select()
				.from(outbox)
				.where(eq(outbox.dedupeKey, `cf_purge:season:${SEASON_ID}:final`))
				.all()
		).toHaveLength(1);

		const again = finaliseSeason(t.db, SEASON_ID, 'owner', undefined, NOW + 1);
		expect(again).toEqual({ kind: 'already_final' });
		expect(trophies()).toHaveLength(3);
		expect(
			t.db.select().from(auditLog).where(eq(auditLog.action, 'season.finalise')).all()
		).toHaveLength(1);
	});

	it('recomputes from the mirror, not from a stale season_standing', () => {
		review();
		t.db
			.insert(seasonStanding)
			.values({
				seasonId: SEASON_ID,
				userId: 'u10',
				points: 9999,
				breakdown: [],
				rank: 1,
				computedAt: 1
			})
			.run();
		finaliseSeason(t.db, SEASON_ID, 'owner', undefined, NOW);
		const rows = t.db.select().from(seasonStanding).all();
		expect(rows.every((r) => r.points < 9999)).toBe(true);
		expect(rows).toHaveLength(10);
	});

	describe('a top-3 tie', () => {
		/** u01 and u02 swap first and second in two races: equal points, no head-to-head games. */
		function tied(): void {
			t.db.delete(seasonStanding).run();
			review({ race: false });
			const rest = users.slice(2);
			addTournament(t.db, 'a', { startsAt: T0 + 60 * DAY });
			addResults(t.db, 'a', ['u01', 'u02', ...rest]);
			addTournament(t.db, 'b', { startsAt: T0 + 67 * DAY });
			addResults(t.db, 'b', ['u02', 'u01', ...rest]);
			addFinalSnapshot(t.db, 'a', NOW - 600_000);
			addFinalSnapshot(t.db, 'b', NOW - 600_000);
		}

		it('is refused without an audited resolution', () => {
			tied();
			const out = finaliseSeason(t.db, SEASON_ID, 'owner', undefined, NOW);
			expect(out.kind === 'blocked' && out.reasons).toEqual(['podium_unresolved']);
			expect(status()).toBe('review');
		});

		it('ignores a resolution whose audit entry does not exist', () => {
			tied();
			const out = finaliseSeason(
				t.db,
				SEASON_ID,
				'owner',
				{ kind: 'shared', auditRef: '999', userIds: ['u01', 'u02'] },
				NOW
			);
			expect(out.kind).toBe('blocked');
		});

		it('writes shared trophies that satisfy the DB triggers', () => {
			tied();
			const ref = audit(t.db, {
				at: NOW,
				actor: 'owner',
				action: 'podium.resolve',
				payload: { kind: 'shared' }
			});
			const out = finaliseSeason(
				t.db,
				SEASON_ID,
				'owner',
				{ kind: 'shared', auditRef: String(ref.seq), userIds: ['u01', 'u02'] },
				NOW
			);
			expect(out.kind).toBe('ok');
			expect(trophies().map((x) => [x.userId, x.rank, x.shared])).toEqual([
				['u01', 1, true],
				['u02', 1, true],
				['u03', 3, false]
			]);
		});

		it('settles the tie with a playoff result given as tiers', () => {
			tied();
			const ref = audit(t.db, {
				at: NOW,
				actor: 'owner',
				action: 'podium.playoff',
				payload: {}
			});
			const out = finaliseSeason(
				t.db,
				SEASON_ID,
				'owner',
				{
					kind: 'playoff',
					auditRef: String(ref.seq),
					userIds: ['u01', 'u02'],
					tiers: [['u02'], ['u01']]
				},
				NOW
			);
			expect(out.kind).toBe('ok');
			expect(trophies().map((x) => [x.userId, x.rank, x.shared])).toEqual([
				['u02', 1, false],
				['u01', 2, false],
				['u03', 3, false]
			]);
		});
	});
});

describe('disqualify', () => {
	it('excludes, audits with the actor and recomputes', () => {
		seedRace(t.db, users);
		expect(disqualify(t.db, SEASON_ID, 'u01', 'engine', 'owner', NOW)).toEqual({
			ok: true,
			changed: true
		});
		const entry = t.db
			.select()
			.from(auditLog)
			.where(eq(auditLog.action, 'season.disqualify'))
			.get()!;
		expect(entry).toMatchObject({ actor: 'owner', target: 'u01' });
		expect(entry.payload).toMatchObject({ reason: 'engine' });
		expect(
			t.db.select().from(seasonStanding).where(eq(seasonStanding.userId, 'u01')).all()
		).toHaveLength(0);
		expect(disqualify(t.db, SEASON_ID, 'u01', 'engine', 'owner', NOW)).toEqual({
			ok: true,
			changed: false
		});
		expect(disqualify(t.db, SEASON_ID, 'ghost', 'x', 'owner', NOW)).toEqual({
			ok: false,
			error: 'not_participant'
		});
	});

	it('refuses once the season is final', () => {
		t.db.update(season).set({ status: 'final' }).run();
		expect(disqualify(t.db, SEASON_ID, 'u01', 'x', 'owner', NOW)).toEqual({
			ok: false,
			error: 'season_final'
		});
	});
});

describe('revokeTrophy', () => {
	it('revokes with a reason and never promotes anybody', () => {
		review();
		finaliseSeason(t.db, SEASON_ID, 'owner', undefined, NOW);
		const [first, second, third] = trophies();
		expect(revokeTrophy(t.db, SEASON_ID, first!.userId, 'banned', 'owner', NOW + 1)).toEqual({
			ok: true,
			rank: 1,
			shared: false
		});
		const active = trophies();
		expect(active.map((x) => [x.userId, x.rank])).toEqual([
			[second!.userId, 2],
			[third!.userId, 3]
		]);
		expect(
			t.db
				.select()
				.from(trophy)
				.where(and(eq(trophy.rank, 1), isNull(trophy.revokedAt)))
				.all()
		).toHaveLength(0);
		const revoked = t.db.select().from(trophy).where(eq(trophy.id, first!.id)).get()!;
		expect(revoked).toMatchObject({ revokedAt: NOW + 1, reason: 'banned' });
		expect(
			t.db.select().from(auditLog).where(eq(auditLog.action, 'trophy.revoke')).get()?.actor
		).toBe('owner');
		expect(revokeTrophy(t.db, SEASON_ID, first!.userId, 'again', 'owner', NOW + 2)).toEqual({
			ok: false,
			error: 'no_active_trophy'
		});
	});
});

describe('requestFreshResyncForReview', () => {
	it('flags only finished tournaments that still score', () => {
		seedRace(t.db, users, 2);
		addTournament(t.db, 'late', {
			startsAt: ENDS_AT - DAY,
			finishedAt: ENDS_AT + 5 * 3_600_000
		});
		addTournament(t.db, 'running', { startsAt: ENDS_AT - DAY, status: 'started' });
		expect(requestFreshResyncForReview(t.db, SEASON_ID, NOW)).toBe(2);
		expect(requestFreshResyncForReview(t.db, 'nope', NOW)).toBe(0);
	});
});

describe('audit chain', () => {
	it('links every entry to the previous hash, starting from the genesis hash', () => {
		review();
		disqualify(t.db, SEASON_ID, 'u03', 'x', 'owner', NOW - 5);
		finaliseSeason(t.db, SEASON_ID, 'owner', undefined, NOW);
		const rows = t.db.select().from(auditLog).orderBy(asc(auditLog.seq)).all();
		expect(rows.length).toBeGreaterThan(1);
		rows.forEach((row, i) => {
			expect(row.prevHash).toBe(i === 0 ? GENESIS_HASH : rows[i - 1]!.hash);
		});
		expect(() => t.db.delete(auditLog).run()).toThrow(/append-only/);
	});
});
