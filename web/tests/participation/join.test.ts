import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Db } from '../../src/lib/server/db/connection.ts';
import { appeal, outbox, seasonInvite, seasonParticipant } from '../../src/lib/server/db/schema.ts';
import {
	type JoinResult,
	approveParticipant,
	getMyParticipation,
	joinSeason,
	leaveSeason,
	listParticipants,
	removeParticipant
} from '../../src/lib/server/participation/index.ts';
import { createInvite, hashInviteCode, revokeInvite } from '../../src/lib/server/seasons/index.ts';
import {
	HOUR,
	NOW,
	SEASON_ID,
	addParticipant,
	addRules,
	addSeason,
	addUser,
	auditActions,
	dumpAll,
	newDb
} from './helpers.ts';

const [ALICE, BOB, CAROL, YOUNG, GHOST, ZED] = [1, 2, 3, 4, 50, 99];

let db: Db;
beforeEach(() => {
	db = newDb();
	addRules(db, 'v1');
	addSeason(db);
});
afterEach(() => db.$client.close());

const join = (userId = ALICE, extra: { inviteCode?: string; acceptedRulesVersion?: string } = {}) =>
	joinSeason(db, { seasonId: SEASON_ID, userId, acceptedRulesVersion: 'v1', ...extra }, NOW);
const reasonsOf = (result: JoinResult): string[] =>
	result.ok || !('reasons' in result) ? [] : [...result.reasons];
const participant = (userId: number) =>
	db.select().from(seasonParticipant).where(eq(seasonParticipant.userId, userId)).get();

describe('eligibility from the mirror', () => {
	it('joins a healthy account, storing the rules version and time', () => {
		addUser(db, ALICE);
		expect(join()).toMatchObject({ ok: true, changed: true, status: 'active' });
		expect(participant(ALICE)).toMatchObject({
			status: 'active',
			rulesVersionAccepted: 'v1',
			rulesAcceptedAt: NOW
		});
		expect(auditActions(db)).toEqual(['participation.join']);
	});

	it('refuses a disabled account', () => {
		addUser(db, ALICE, { disabled: true });
		const result = join();
		expect(result).toMatchObject({ ok: false, error: 'not_eligible' });
		expect(reasonsOf(result)).toEqual(['account_not_in_good_standing']);
		expect(participant(ALICE)).toBeUndefined();
		expect(auditActions(db)).toEqual([]);
	});

	it('refuses an unknown account without touching the database', () => {
		expect(join(GHOST)).toEqual({ ok: false, error: 'not_allowed' });
		expect(db.select().from(seasonParticipant).all()).toEqual([]);
		expect(auditActions(db)).toEqual([]);
	});

	it('does not ask for the rules when the season does not require them', () => {
		db.$client.exec(
			`UPDATE season SET config = '{"eligibility":{"requireRulesAccepted":false}}'`
		);
		addUser(db, ALICE);
		expect(join(ALICE, { acceptedRulesVersion: undefined })).toMatchObject({ ok: true });
		expect(participant(ALICE)).toMatchObject({
			rulesVersionAccepted: null,
			rulesAcceptedAt: null
		});
	});

	it('refuses without the current rules version and reports a stale version', () => {
		addUser(db, ALICE);
		for (const accepted of [undefined, 'v0']) {
			const result = join(ALICE, { acceptedRulesVersion: accepted });
			expect(result).toMatchObject({ ok: false, error: 'not_eligible' });
			expect(reasonsOf(result)).toContain('rules_not_accepted');
		}
	});

	it('refuses when no rules were ever published', () => {
		db.$client.exec('DELETE FROM rules_version');
		db.$client.exec('UPDATE season SET rules_version = NULL');
		addUser(db, ALICE);
		expect(join()).toEqual({ ok: false, error: 'no_rules_published' });
	});

	it('refuses a closed season and an unknown season', () => {
		addUser(db, ALICE);
		db.$client.exec("UPDATE season SET status = 'closing'");
		const result = join();
		expect(reasonsOf(result)).toContain('season_closed');
		expect(joinSeason(db, { seasonId: 'nope', userId: ALICE }, NOW)).toEqual({
			ok: false,
			error: 'unknown_season'
		});
	});

	it('reports every failing reason at once', () => {
		addUser(db, ALICE, { disabled: true });
		const result = join(ALICE, { acceptedRulesVersion: undefined });
		expect(reasonsOf(result).sort()).toEqual(
			['account_not_in_good_standing', 'rules_not_accepted'].sort()
		);
	});

	it('rejects malformed input without touching the database', () => {
		expect(joinSeason(db, { seasonId: '', userId: ALICE }, NOW)).toEqual({
			ok: false,
			error: 'invalid_input'
		});
	});
});

describe('registration modes', () => {
	it.each([
		['open', 'active'],
		['approval', 'pending']
	] as const)('%s -> %s', (registration, status) => {
		db.$client.exec(`UPDATE season SET registration = '${registration}'`);
		addUser(db, ALICE);
		expect(join()).toMatchObject({ ok: true, status });
	});

	it('invite_only needs a valid code and starts pending', () => {
		db.$client.exec("UPDATE season SET registration = 'invite_only'");
		addUser(db, ALICE);
		const refused = join();
		expect(reasonsOf(refused)).toEqual(['invite_required']);
		const invite = createInvite(db, { seasonId: SEASON_ID }, 'admin', NOW);
		if (!invite.ok) throw new Error('invite');
		expect(reasonsOf(join(ALICE, { inviteCode: 'wrong-code' }))).toEqual(['invite_required']);
		expect(join(ALICE, { inviteCode: invite.code })).toMatchObject({
			ok: true,
			status: 'pending'
		});
	});

	it('ignores an invitation code in the other modes', () => {
		addUser(db, ALICE);
		expect(join(ALICE, { inviteCode: 'whatever' })).toMatchObject({
			ok: true,
			status: 'active'
		});
		expect(db.select().from(seasonInvite).all()).toEqual([]);
	});
});

describe('invitation redemption', () => {
	let code: string;
	let inviteId: string;
	const make = (input: { maxUses?: number | null; expiresAt?: number | null } = {}) => {
		const invite = createInvite(db, { seasonId: SEASON_ID, ...input }, 'admin', NOW - HOUR);
		if (!invite.ok) throw new Error('invite');
		code = invite.code;
		inviteId = invite.inviteId;
	};
	const uses = () =>
		db.select().from(seasonInvite).where(eq(seasonInvite.id, inviteId)).get()!.uses;
	const reasons = reasonsOf;

	beforeEach(() => {
		db.$client.exec("UPDATE season SET registration = 'invite_only'");
		addUser(db, ALICE);
		addUser(db, BOB);
		addUser(db, CAROL);
	});

	it('counts uses and stops at max uses (two sequential redemptions of the last seat)', () => {
		make({ maxUses: 1 });
		expect(join(ALICE, { inviteCode: code })).toMatchObject({ ok: true });
		expect(reasons(join(BOB, { inviteCode: code }))).toEqual(['invite_exhausted']);
		expect(uses()).toBe(1);
		expect(participant(BOB)).toBeUndefined();
		expect(participant(ALICE)?.inviteId).toBe(inviteId);
	});

	it('allows unlimited uses when max uses is null', () => {
		make({ maxUses: null });
		for (const id of [ALICE, BOB, CAROL]) {
			expect(join(id, { inviteCode: code })).toMatchObject({ ok: true });
		}
		expect(uses()).toBe(3);
	});

	it('refuses an expired code (at the expiry instant too)', () => {
		make({ expiresAt: NOW });
		expect(reasons(join(ALICE, { inviteCode: code }))).toEqual(['invite_expired']);
		expect(uses()).toBe(0);
	});

	it('accepts a code until the instant it expires', () => {
		make({ expiresAt: NOW + 1 });
		expect(join(ALICE, { inviteCode: code })).toMatchObject({ ok: true });
	});

	it('refuses a revoked code, and revoking keeps used seats used', () => {
		make({});
		expect(join(ALICE, { inviteCode: code })).toMatchObject({ ok: true });
		expect(revokeInvite(db, inviteId, 'admin', NOW)).toEqual({ ok: true, changed: true });
		expect(reasons(join(BOB, { inviteCode: code }))).toEqual(['invite_revoked']);
		expect(uses()).toBe(1);
		expect(revokeInvite(db, inviteId, 'admin', NOW)).toEqual({ ok: true, changed: false });
	});

	it("does not accept another season's code", () => {
		make({});
		addSeason(db, { id: 'season-2', registration: 'invite_only' });
		const result = joinSeason(
			db,
			{ seasonId: 'season-2', userId: ALICE, inviteCode: code, acceptedRulesVersion: 'v1' },
			NOW
		);
		expect(reasons(result)).toEqual(['invite_required']);
		expect(uses()).toBe(0);
	});

	it('does not spend a seat when the player is not eligible', () => {
		make({ maxUses: 1 });
		addUser(db, YOUNG, { disabled: true });
		expect(join(YOUNG, { inviteCode: code })).toMatchObject({ ok: false });
		expect(uses()).toBe(0);
		expect(join(ALICE, { inviteCode: code })).toMatchObject({ ok: true });
	});

	it('a second join is a no-op and spends no second seat', () => {
		make({ maxUses: 5 });
		join(ALICE, { inviteCode: code });
		expect(join(ALICE, { inviteCode: code })).toMatchObject({ ok: true, changed: false });
		expect(uses()).toBe(1);
	});

	it('the code is stored and logged nowhere; only its hash is', () => {
		make({ maxUses: 5 });
		join(ALICE, { inviteCode: code });
		expect(db.select().from(seasonInvite).get()?.codeHash).toBe(hashInviteCode(code));
		expect(dumpAll(db)).not.toContain(code);
	});
});

describe('idempotence and status', () => {
	it('joining twice is a no-op with one participant row and one audit entry', () => {
		addUser(db, ALICE);
		join();
		expect(join()).toMatchObject({ ok: true, changed: false, status: 'active' });
		expect(db.select().from(seasonParticipant).all()).toHaveLength(1);
		expect(auditActions(db)).toEqual(['participation.join']);
	});

	it('a removed player cannot simply join again', () => {
		addUser(db, ALICE);
		join();
		leaveSeason(db, { seasonId: SEASON_ID, userId: ALICE }, NOW);
		expect(join()).toEqual({ ok: false, error: 'not_allowed' });
	});

	it('approval moves pending to active once (CAS)', () => {
		db.$client.exec("UPDATE season SET registration = 'approval'");
		addUser(db, ALICE);
		join();
		expect(
			approveParticipant(db, { seasonId: SEASON_ID, userId: ALICE }, 'admin', NOW)
		).toEqual({ ok: true, changed: true });
		expect(participant(ALICE)?.status).toBe('active');
		expect(
			approveParticipant(db, { seasonId: SEASON_ID, userId: ALICE }, 'admin', NOW)
		).toMatchObject({
			ok: true,
			changed: false
		});
		expect(approveParticipant(db, { seasonId: SEASON_ID, userId: ZED }, 'admin', NOW)).toEqual({
			ok: false,
			error: 'not_participant'
		});
		db.$client.exec("UPDATE season_participant SET status = 'removed'");
		expect(
			approveParticipant(db, { seasonId: SEASON_ID, userId: ALICE }, 'admin', NOW)
		).toEqual({
			ok: false,
			error: 'not_pending'
		});
		expect(auditActions(db)).toEqual(['participation.join', 'participation.approve']);
	});

	it('getMyParticipation reports the next step', () => {
		addUser(db, ALICE);
		expect(getMyParticipation(db, { seasonId: SEASON_ID, userId: ALICE }, NOW)).toBeNull();
		join();
		const step = () => getMyParticipation(db, { seasonId: SEASON_ID, userId: ALICE }, NOW);
		expect(step()).toMatchObject({ status: 'active', nextStep: 'participation.next.play' });
		addRules(db, 'v2', { material: true, effectiveAt: NOW - HOUR });
		expect(step()).toMatchObject({
			needsReacceptance: true,
			nextStep: 'participation.next.accept_rules'
		});
		db.$client.exec("UPDATE season_participant SET status = 'pending'");
		expect(step()?.nextStep).toBe('participation.next.accept_rules');
		db.$client.exec("UPDATE season_participant SET rules_version_accepted = 'v2'");
		expect(step()?.nextStep).toBe('participation.next.await_approval');
		db.$client.exec("UPDATE season_participant SET status = 'dq'");
		expect(step()?.nextStep).toBe('participation.next.disqualified');
		db.$client.exec("UPDATE season_participant SET status = 'removed'");
		expect(step()?.nextStep).toBe('participation.next.removed');
	});

	it('lists participants by status', () => {
		addUser(db, ALICE);
		addUser(db, BOB);
		addParticipant(db, ALICE, 'active');
		addParticipant(db, BOB, 'pending');
		expect(listParticipants(db, SEASON_ID, 'pending')).toMatchObject([
			{ userId: BOB, displayName: 'P2', status: 'pending' }
		]);
		expect(listParticipants(db, SEASON_ID)).toHaveLength(2);
	});
});

describe('leaving and removal', () => {
	beforeEach(() => {
		addUser(db, ALICE);
		addUser(db, BOB);
		addParticipant(db, ALICE);
		addParticipant(db, BOB);
	});

	it('removal marks the player, audits it and queues the cache purge', () => {
		const result = removeParticipant(
			db,
			{ seasonId: SEASON_ID, userId: ALICE, reason: 'alt account' },
			'admin',
			NOW
		);
		expect(result).toEqual({ ok: true, changed: true });
		expect(participant(ALICE)).toMatchObject({ status: 'removed', reason: 'alt account' });
		expect(auditActions(db)).toEqual(['participation.remove']);
		expect(
			db
				.select()
				.from(outbox)
				.all()
				.map((o) => o.kind)
		).toEqual(['cf_purge']);
	});

	it('removing twice changes nothing more', () => {
		const input = { seasonId: SEASON_ID, userId: ALICE, reason: 'x' };
		removeParticipant(db, input, 'admin', NOW);
		expect(removeParticipant(db, input, 'admin', NOW)).toMatchObject({
			ok: true,
			changed: false
		});
		expect(auditActions(db)).toEqual(['participation.remove']);
	});

	it('needs a reason, a participant and a season that is not final', () => {
		const base = { seasonId: SEASON_ID, userId: ALICE };
		expect(removeParticipant(db, { ...base, reason: ' ' }, 'admin', NOW)).toMatchObject({
			error: 'invalid_input'
		});
		expect(
			removeParticipant(db, { ...base, userId: ZED, reason: 'x' }, 'admin', NOW)
		).toMatchObject({
			error: 'not_participant'
		});
		db.$client.exec("UPDATE season SET status = 'final'");
		expect(removeParticipant(db, { ...base, reason: 'x' }, 'admin', NOW)).toMatchObject({
			error: 'season_final'
		});
		expect(auditActions(db)).toEqual([]);
	});

	it('a disqualified player is left to the standings service', () => {
		db.$client.exec(`UPDATE season_participant SET status = 'dq' WHERE user_id = ${ALICE}`);
		expect(
			removeParticipant(db, { seasonId: SEASON_ID, userId: ALICE, reason: 'x' }, 'admin', NOW)
		).toEqual({ ok: false, error: 'already_dq' });
	});

	it('leaving records reason left and audits as the player', () => {
		const result = leaveSeason(db, { seasonId: SEASON_ID, userId: ALICE }, NOW);
		expect(result).toMatchObject({ ok: true, changed: true });
		expect(participant(ALICE)).toMatchObject({ status: 'removed', reason: 'left' });
		expect(auditActions(db)).toEqual(['participation.leave']);
		expect(db.select().from(appeal).all()).toEqual([]);
	});
});
