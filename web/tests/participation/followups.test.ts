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
	createSeasonTournament,
	type TournamentSpec
} from '../../src/lib/server/organizer/index.ts';
import {
	APPEAL_ACCEPTED_REASON,
	applyAppealFollowUp,
	applyRemovalFollowUps
} from '../../src/lib/server/participation/followups.ts';
import { removeParticipant } from '../../src/lib/server/participation/index.ts';
import { disqualify } from '../../src/lib/server/standings/service.ts';
import { recomputeSeason } from '../../src/lib/server/standings/recompute.ts';
import {
	arenaSpec,
	organizerHarness,
	swissSpec,
	SEASON_ID,
	type OrganizerHarness
} from '../organizer/harness.ts';
import { withClient } from '../organizer/harness.ts';
import {
	SEASON_ID as WORLD_SEASON,
	T0,
	seedRace,
	seedSeason,
	tempDb,
	type TestDb
} from '../standings/world.ts';

describe('applyRemovalFollowUps', () => {
	let h: OrganizerHarness;
	beforeEach(async () => {
		h = await organizerHarness();
	});
	afterEach(() => h.close());

	const prize = async (
		spec: TournamentSpec = arenaSpec({ prizeDeciding: true, name: 'Final' })
	) => {
		const r = await createSeasonTournament(h.ctx(), { seasonId: SEASON_ID, spec }, 'admin');
		if (r.status !== 'confirmed' || !r.lichessId) throw new Error('create failed');
		return r.lichessId;
	};
	const actions = () =>
		h.db
			.select()
			.from(auditLog)
			.orderBy(auditLog.seq)
			.all()
			.map((r) => r.action);

	it('refreshes the allow-list of each listed tournament and audits the outcome', async () => {
		const id = await prize();
		const removed = removeParticipant(
			h.db,
			{ seasonId: SEASON_ID, userId: 'bob', reason: 'cheating' },
			'admin',
			h.clock.now
		);
		if (!removed.ok) throw new Error('removal failed');
		expect(removed.followUp.refreshAllowList).toEqual([id]);
		const result = await applyRemovalFollowUps(h.db, h.ctx(), removed.followUp, 'admin');
		expect(result.refreshed).toEqual([
			{ lichessId: id, outcome: expect.objectContaining({ status: 'confirmed' }) }
		]);
		expect(h.mock.arena(id).conditions?.['conditions.allowList']).toBe('alice,carol,dave');
		expect(actions()).toContain('participation.allowlist_refresh');
	});

	it('tolerates a failing tournament and still handles the others', async () => {
		const arena = await prize();
		const swiss = await prize(swissSpec({ prizeDeciding: true, name: 'Swiss final' }));
		removeParticipant(
			h.db,
			{ seasonId: SEASON_ID, userId: 'bob', reason: 'x' },
			'admin',
			h.clock.now
		);
		const broken = h.ctx({
			client: withClient(h.client, {
				updateArena: async () => {
					throw new Error('boom');
				}
			})
		});
		const result = await applyRemovalFollowUps(
			h.db,
			broken,
			{ kickIntentId: null, refreshAllowList: ['unknown-id', arena, swiss] },
			'admin'
		);
		expect(result.refreshed.map((r) => [r.lichessId, r.outcome.status])).toEqual([
			['unknown-id', 'refused'],
			[arena, expect.not.stringMatching(/^confirmed$/)],
			[swiss, 'confirmed']
		]);
		const last = h.db.select().from(auditLog).orderBy(auditLog.seq).all().at(-1)!;
		expect(last.action).toBe('participation.allowlist_refresh');
		expect(JSON.stringify(last.payload)).not.toContain('boom');
	});
});

describe('applyAppealFollowUp', () => {
	let t: TestDb;
	let users: string[];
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
	const target = (userId: string) => ({ seasonId: WORLD_SEASON, userId });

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
			expect(result).toMatchObject({ ok: true, changed: true, lichessFlagStays: false });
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
			const [a, b] = users as [string, string];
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
					{ type: 'reinstate_participant', ...target('nobody') },
					'admin'
				)
			).toMatchObject({ ok: false, error: 'not_participant' });
			t.db.$client.prepare("UPDATE season SET status = 'final'").run();
			expect(
				applyAppealFollowUp(t.db, { type: 'reinstate_participant', ...target(a) }, 'admin')
			).toMatchObject({ ok: false, error: 'season_final' });
		});

		it('says a Lichess flag keeps the player excluded from scoring', () => {
			const victim = users[0]!;
			disqualify(t.db, WORLD_SEASON, victim, 'x', 'admin', T0 + 1);
			t.db.update(user).set({ tosViolation: true }).where(eq(user.lichessId, victim)).run();
			const result = applyAppealFollowUp(
				t.db,
				{ type: 'reinstate_participant', ...target(victim) },
				'admin',
				T0 + 2
			);
			expect(result).toMatchObject({ ok: true, changed: true, lichessFlagStays: true });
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
					{ type: 'review_standing', seasonId: 'nope', userId: 'x' },
					'admin'
				)
			).toEqual({ type: 'review_standing', ok: false, error: 'unknown_season' });
		});
	});

	describe('clear_flag', () => {
		const report = (id: string, userId: string, status = 'open') =>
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
			const [a, b] = users as [string, string];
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
				lichessFlags: [],
				lichessFlagStays: false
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

		it('never clears a Lichess flag: the user stays flagged and excluded', () => {
			const victim = users[0]!;
			t.db.update(user).set({ disabled: true }).where(eq(user.lichessId, victim)).run();
			report('r1', victim);
			const result = applyAppealFollowUp(
				t.db,
				{ type: 'clear_flag', ...target(victim) },
				'admin'
			);
			expect(result).toMatchObject({
				closedReports: 1,
				lichessFlags: ['disabled'],
				lichessFlagStays: true
			});
			expect(t.db.select().from(user).where(eq(user.lichessId, victim)).get()?.disabled).toBe(
				true
			);
		});
	});
});
