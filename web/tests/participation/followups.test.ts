import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
	auditLog,
	flagReport,
	outbox,
	seasonParticipant,
	seasonStanding,
	user
} from '../../src/lib/server/db/schema.ts';
import {
	APPEAL_ACCEPTED_REASON,
	applyAppealFollowUp
} from '../../src/lib/server/participation/followups.ts';
import { disqualify } from '../../src/lib/server/standings/service.ts';
import { recomputeSeason } from '../../src/lib/server/standings/recompute.ts';
import {
	SEASON_ID as WORLD_SEASON,
	T0,
	seedRace,
	seedSeason,
	tempDb,
	type TestDb
} from '../standings/world.ts';

describe('applyAppealFollowUp', () => {
	let t: TestDb;
	let users: number[];
	beforeEach(() => {
		t = tempDb();
		users = seedSeason(t.db, { status: 'review', reviewEndsAt: T0 + 90 * 86_400_000 });
		seedRace(t.db, users);
		recomputeSeason(t.db, WORLD_SEASON, T0);
	});
	afterEach(() => t.close());

	const standings = () =>
		t.db
			.select()
			.from(seasonStanding)
			.orderBy(seasonStanding.rank)
			.all()
			.map((r) => [r.userId, r.rank, r.points]);
	const auditCount = () => t.db.select().from(auditLog).all().length;
	const target = (userId: number) => ({ seasonId: WORLD_SEASON, userId });

	describe('reinstate_participant', () => {
		it('brings a disqualified player back with a reason and recomputes to the original standings', () => {
			const baseline = standings();
			const victim = users[0]!;
			disqualify(t.db, WORLD_SEASON, victim, 'engine use', 'admin', T0 + 1);
			expect(standings()).not.toEqual(baseline);
			const result = applyAppealFollowUp(
				t.db,
				{ type: 'reinstate_participant', ...target(victim) },
				'admin',
				T0 + 2
			);
			expect(result).toMatchObject({ ok: true, changed: true, accountDisabled: false });
			expect(standings()).toEqual(baseline);
			const part = t.db
				.select()
				.from(seasonParticipant)
				.where(eq(seasonParticipant.userId, victim))
				.get();
			expect(part).toMatchObject({ status: 'active', reason: APPEAL_ACCEPTED_REASON });
			const reinstated = t.db
				.select()
				.from(auditLog)
				.where(eq(auditLog.action, 'season.reinstate'))
				.get();
			expect(reinstated?.payload).toMatchObject({
				previousStatus: 'dq',
				previousReason: 'engine use',
				reason: APPEAL_ACCEPTED_REASON
			});
			expect(
				t.db
					.select()
					.from(outbox)
					.all()
					.some((o) => o.dedupeKey.startsWith('cf_purge:reinstate:'))
			).toBe(true);
		});

		it('is idempotent and refuses what it cannot reinstate', () => {
			const [a, b] = users as [number, number];
			expect(
				applyAppealFollowUp(t.db, { type: 'reinstate_participant', ...target(a) }, 'admin')
			).toMatchObject({ ok: true, changed: false });
			t.db
				.update(seasonParticipant)
				.set({ status: 'pending' })
				.where(eq(seasonParticipant.userId, b))
				.run();
			expect(
				applyAppealFollowUp(t.db, { type: 'reinstate_participant', ...target(b) }, 'admin')
			).toEqual({ type: 'reinstate_participant', ok: false, error: 'not_excluded' });
			expect(
				applyAppealFollowUp(
					t.db,
					{ type: 'reinstate_participant', ...target(9999) },
					'admin'
				)
			).toMatchObject({ ok: false, error: 'not_participant' });
			t.db.$client.prepare("UPDATE season SET status = 'final'").run();
			expect(
				applyAppealFollowUp(t.db, { type: 'reinstate_participant', ...target(a) }, 'admin')
			).toMatchObject({ ok: false, error: 'season_final' });
		});

		it('says a disabled account keeps the player excluded from scoring', () => {
			const victim = users[0]!;
			disqualify(t.db, WORLD_SEASON, victim, 'x', 'admin', T0 + 1);
			t.db.update(user).set({ disabled: true }).where(eq(user.id, victim)).run();
			const result = applyAppealFollowUp(
				t.db,
				{ type: 'reinstate_participant', ...target(victim) },
				'admin',
				T0 + 2
			);
			expect(result).toMatchObject({ ok: true, changed: true, accountDisabled: true });
			expect(standings().some(([id]) => id === victim)).toBe(false);
		});
	});

	describe('review_standing', () => {
		it('returns the podium and standing before and after and applies nothing', () => {
			const before = standings();
			const audits = auditCount();
			t.db.$client
				.prepare("UPDATE season_participant SET status = 'dq' WHERE user_id = ?")
				.run(users[0]);
			const result = applyAppealFollowUp(
				t.db,
				{ type: 'review_standing', ...target(users[0]!) },
				'admin'
			);
			expect(result).toMatchObject({ ok: true });
			if (!result.ok || result.type !== 'review_standing') throw new Error('unexpected');
			expect(result.standing.before).not.toBeNull();
			expect(result.standing.after).toBeNull();
			expect(result.podium.after.places).toHaveLength(3);
			expect(result.podium.after.places.map((p) => p.userId)).not.toContain(users[0]);
			expect(standings()).toEqual(before);
			expect(auditCount()).toBe(audits);
		});

		it('reports an unknown season', () => {
			expect(
				applyAppealFollowUp(
					t.db,
					{ type: 'review_standing', seasonId: 'nope', userId: 1 },
					'admin'
				)
			).toEqual({ type: 'review_standing', ok: false, error: 'unknown_season' });
		});
	});

	describe('clear_flag', () => {
		const report = (id: string, userId: number, status = 'open') =>
			t.db
				.insert(flagReport)
				.values({
					id,
					seasonId: WORLD_SEASON,
					userId,
					note: 'sync note',
					status,
					createdBy: 'sync',
					createdAt: T0
				})
				.run();

		it('closes only our own report as a false positive', () => {
			const [a, b] = users as [number, number];
			report('r1', a);
			report('r2', b);
			const result = applyAppealFollowUp(
				t.db,
				{ type: 'clear_flag', ...target(a) },
				'admin',
				T0 + 5
			);
			expect(result).toEqual({
				type: 'clear_flag',
				ok: true,
				closedReports: 1,
				accountDisabled: false
			});
			const statuses = t.db.select().from(flagReport).orderBy(flagReport.id).all();
			expect(statuses.map((r) => r.status)).toEqual(['false_positive', 'open']);
			expect(
				applyAppealFollowUp(t.db, { type: 'clear_flag', ...target(a) }, 'admin')
			).toMatchObject({ closedReports: 0 });
			expect(
				t.db.select().from(auditLog).where(eq(auditLog.action, 'flag.clear')).all()
			).toHaveLength(1);
		});

		it('never enables a disabled account: the user stays excluded', () => {
			const victim = users[0]!;
			t.db.update(user).set({ disabled: true }).where(eq(user.id, victim)).run();
			report('r1', victim);
			const result = applyAppealFollowUp(
				t.db,
				{ type: 'clear_flag', ...target(victim) },
				'admin'
			);
			expect(result).toMatchObject({ closedReports: 1, accountDisabled: true });
			expect(t.db.select().from(user).where(eq(user.id, victim)).get()?.disabled).toBe(true);
		});
	});
});
