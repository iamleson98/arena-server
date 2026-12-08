import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Db } from '../../src/lib/server/db/connection.ts';
import {
	appeal,
	organizerIntent,
	outbox,
	seasonInvite,
	seasonParticipant,
	syncState
} from '../../src/lib/server/db/schema.ts';
import {
	type JoinResult,
	approveParticipant,
	getMyParticipation,
	joinSeason,
	leaveSeason,
	listParticipants,
	ratingSnapshot,
	removeParticipant
} from '../../src/lib/server/participation/index.ts';
import { createInvite, hashInviteCode, revokeInvite } from '../../src/lib/server/seasons/index.ts';
import {
	DAY,
	HOUR,
	NOW,
	SEASON_ID,
	TEAM,
	addParticipant,
	addRules,
	addSeason,
	addTeamMember,
	addTournament,
	addUser,
	auditActions,
	dumpAll,
	newDb,
	type UserSeed
} from './helpers.ts';

let db: Db;
beforeEach(() => {
	db = newDb();
	addRules(db, 'v1');
	addSeason(db);
});
afterEach(() => db.$client.close());

const join = (
	userId = 'alice',
	extra: { inviteCode?: string; acceptedRulesVersion?: string } = {}
) => joinSeason(db, { seasonId: SEASON_ID, userId, acceptedRulesVersion: 'v1', ...extra }, NOW);
const reasonsOf = (result: JoinResult): string[] =>
	result.ok || !('reasons' in result) ? [] : [...result.reasons];
const participant = (userId: string) =>
	db.select().from(seasonParticipant).where(eq(seasonParticipant.userId, userId)).get();

describe('eligibility from the mirror', () => {
	it('joins a healthy account, storing the rules version and time', () => {
		addUser(db, 'alice');
		expect(join()).toMatchObject({ ok: true, changed: true, status: 'active' });
		expect(participant('alice')).toMatchObject({
			status: 'active',
			rulesVersionAccepted: 'v1',
			rulesAcceptedAt: NOW,
			band: '1600-1999'
		});
		expect(auditActions(db)).toEqual(['participation.join']);
	});

	const cases: [string, Partial<UserSeed>, string][] = [
		['account too young', { createdAtLichess: NOW - 3 * DAY }, 'account_too_young'],
		['account age unknown', { createdAtLichess: null }, 'account_age_unknown'],
		['too few rated games', { ratings: { blitz: 1500, ratedGames: 5 } }, 'too_few_rated_games'],
		['rated games unknown', { ratings: { blitz: 1500 } }, 'rated_games_unknown'],
		['no ratings at all', { ratings: null }, 'rated_games_unknown'],
		['disabled', { disabled: true }, 'account_not_in_good_standing'],
		['tos violation', { tosViolation: true }, 'account_not_in_good_standing']
	];
	it.each(cases)('refuses: %s', (_name, over, reason) => {
		addUser(db, 'alice', over);
		const result = join();
		expect(result).toMatchObject({ ok: false, error: 'not_eligible' });
		expect(reasonsOf(result)).toContain(reason);
		expect(participant('alice')).toBeUndefined();
		expect(auditActions(db)).toEqual([]);
	});

	it('refuses without the current rules version and reports a stale version', () => {
		addUser(db, 'alice');
		for (const accepted of [undefined, 'v0']) {
			const result = join('alice', { acceptedRulesVersion: accepted });
			expect(result).toMatchObject({ ok: false, error: 'not_eligible' });
			expect(reasonsOf(result)).toContain('rules_not_accepted');
		}
	});

	it('refuses when no rules were ever published', () => {
		db.$client.exec('DELETE FROM rules_version');
		db.$client.exec('UPDATE season SET rules_version = NULL');
		addUser(db, 'alice');
		expect(join()).toEqual({ ok: false, error: 'no_rules_published' });
	});

	it('refuses a closed season and an unknown season', () => {
		addUser(db, 'alice');
		db.$client.exec("UPDATE season SET status = 'closing'");
		const result = join();
		expect(reasonsOf(result)).toContain('season_closed');
		expect(joinSeason(db, { seasonId: 'nope', userId: 'alice' }, NOW)).toEqual({
			ok: false,
			error: 'unknown_season'
		});
	});

	it('reports every failing reason at once', () => {
		addUser(db, 'alice', {
			createdAtLichess: NOW - DAY,
			ratings: { blitz: 1500, ratedGames: 1 }
		});
		const result = join('alice', { acceptedRulesVersion: undefined });
		expect(reasonsOf(result).sort()).toEqual(
			['account_too_young', 'rules_not_accepted', 'too_few_rated_games'].sort()
		);
	});

	it('rejects malformed input without touching the database', () => {
		expect(joinSeason(db, { seasonId: '', userId: 'alice' }, NOW)).toEqual({
			ok: false,
			error: 'invalid_input'
		});
	});
});

describe('stale or missing mirror', () => {
	const recheck = (id: string) =>
		db
			.select()
			.from(syncState)
			.where(eq(syncState.key, `recheck:profile:${id}`))
			.get();

	it('asks for a profile refresh when the mirror is older than 6 h', () => {
		addUser(db, 'alice', { lastProfileSyncAt: NOW - 6 * HOUR - 1 });
		expect(join()).toEqual({ ok: false, error: 'profile_refresh_needed' });
		expect(recheck('alice')).toBeDefined();
		expect(participant('alice')).toBeUndefined();
	});

	it('accepts a mirror exactly 6 h old', () => {
		addUser(db, 'alice', { lastProfileSyncAt: NOW - 6 * HOUR });
		expect(join()).toMatchObject({ ok: true });
		expect(recheck('alice')).toBeUndefined();
	});

	it('treats a never-synced profile and a missing user as stale', () => {
		addUser(db, 'alice', { lastProfileSyncAt: null });
		expect(join()).toEqual({ ok: false, error: 'profile_refresh_needed' });
		expect(join('ghost')).toEqual({ ok: false, error: 'profile_refresh_needed' });
		expect(recheck('ghost')).toBeDefined();
	});
});

describe('registration modes', () => {
	it.each([
		['open', 'active'],
		['approval', 'pending']
	] as const)('%s -> %s', (registration, status) => {
		db.$client.exec(`UPDATE season SET registration = '${registration}'`);
		addUser(db, 'alice');
		expect(join()).toMatchObject({ ok: true, status });
	});

	it('invite_only needs a valid code and starts pending', () => {
		db.$client.exec("UPDATE season SET registration = 'invite_only'");
		addUser(db, 'alice');
		const refused = join();
		expect(reasonsOf(refused)).toEqual(['invite_required']);
		const invite = createInvite(db, { seasonId: SEASON_ID }, 'admin', NOW);
		if (!invite.ok) throw new Error('invite');
		expect(reasonsOf(join('alice', { inviteCode: 'wrong-code' }))).toEqual(['invite_required']);
		expect(join('alice', { inviteCode: invite.code })).toMatchObject({
			ok: true,
			status: 'pending'
		});
	});

	it('ignores an invitation code in the other modes', () => {
		addUser(db, 'alice');
		expect(join('alice', { inviteCode: 'whatever' })).toMatchObject({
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
		addUser(db, 'alice');
		addUser(db, 'bob');
		addUser(db, 'carol');
	});

	it('counts uses and stops at max uses (two sequential redemptions of the last seat)', () => {
		make({ maxUses: 1 });
		expect(join('alice', { inviteCode: code })).toMatchObject({ ok: true });
		expect(reasons(join('bob', { inviteCode: code }))).toEqual(['invite_exhausted']);
		expect(uses()).toBe(1);
		expect(participant('bob')).toBeUndefined();
		expect(participant('alice')?.inviteId).toBe(inviteId);
	});

	it('allows unlimited uses when max uses is null', () => {
		make({ maxUses: null });
		for (const id of ['alice', 'bob', 'carol']) {
			expect(join(id, { inviteCode: code })).toMatchObject({ ok: true });
		}
		expect(uses()).toBe(3);
	});

	it('refuses an expired code (at the expiry instant too)', () => {
		make({ expiresAt: NOW });
		expect(reasons(join('alice', { inviteCode: code }))).toEqual(['invite_expired']);
		expect(uses()).toBe(0);
	});

	it('accepts a code until the instant it expires', () => {
		make({ expiresAt: NOW + 1 });
		expect(join('alice', { inviteCode: code })).toMatchObject({ ok: true });
	});

	it('refuses a revoked code, and revoking keeps used seats used', () => {
		make({});
		expect(join('alice', { inviteCode: code })).toMatchObject({ ok: true });
		expect(revokeInvite(db, inviteId, 'admin', NOW)).toEqual({ ok: true, changed: true });
		expect(reasons(join('bob', { inviteCode: code }))).toEqual(['invite_revoked']);
		expect(uses()).toBe(1);
		expect(revokeInvite(db, inviteId, 'admin', NOW)).toEqual({ ok: true, changed: false });
	});

	it("does not accept another season's code", () => {
		make({});
		addSeason(db, { id: 'season-2', teamId: 'other', registration: 'invite_only' });
		const result = joinSeason(
			db,
			{ seasonId: 'season-2', userId: 'alice', inviteCode: code, acceptedRulesVersion: 'v1' },
			NOW
		);
		expect(reasons(result)).toEqual(['invite_required']);
		expect(uses()).toBe(0);
	});

	it('does not spend a seat when the player is not eligible', () => {
		make({ maxUses: 1 });
		addUser(db, 'young', { createdAtLichess: NOW - DAY });
		expect(join('young', { inviteCode: code })).toMatchObject({ ok: false });
		expect(uses()).toBe(0);
		expect(join('alice', { inviteCode: code })).toMatchObject({ ok: true });
	});

	it('a second join is a no-op and spends no second seat', () => {
		make({ maxUses: 5 });
		join('alice', { inviteCode: code });
		expect(join('alice', { inviteCode: code })).toMatchObject({ ok: true, changed: false });
		expect(uses()).toBe(1);
	});

	it('the code is stored and logged nowhere; only its hash is', () => {
		make({ maxUses: 5 });
		join('alice', { inviteCode: code });
		expect(db.select().from(seasonInvite).get()?.codeHash).toBe(hashInviteCode(code));
		expect(dumpAll(db)).not.toContain(code);
	});
});

describe('ratings and bands', () => {
	it('uses the stronger of the 90-day peak and the current rating, so lowering a rating changes nothing', () => {
		expect(
			ratingSnapshot({ blitz: 1100, 'peak90.blitz': 1700, ratedGames: 30 }, ['blitz'])
		).toEqual({
			ratingAtJoin: 1100,
			ratingPeak90: 1700,
			band: '1600-1999',
			bandProvisional: false
		});
	});

	it('is provisional without a known peak: current rating, peak stored as null', () => {
		addUser(db, 'alice', { ratings: { blitz: 1450, ratedGames: 30 } });
		expect(join()).toMatchObject({ ok: true, band: '1200-1599', bandProvisional: true });
		expect(participant('alice')).toMatchObject({
			band: '1200-1599',
			ratingAtJoin: 1450,
			ratingPeak90: null
		});
		expect(
			getMyParticipation(db, { seasonId: SEASON_ID, userId: 'alice' }, NOW)?.bandProvisional
		).toBe(true);
	});

	it('takes the lowest band for an unrated perf, flagged provisional', () => {
		expect(ratingSnapshot({ rapid: 1800, ratedGames: 30 }, ['blitz'])).toEqual({
			ratingAtJoin: null,
			ratingPeak90: null,
			band: 'U1200',
			bandProvisional: true
		});
	});

	it('covers every perf of the season scope', () => {
		const snapshot = ratingSnapshot(
			{ blitz: 1300, rapid: 1900, 'peak90.rapid': 2050, ratedGames: 30 },
			['blitz', 'rapid']
		);
		expect(snapshot).toMatchObject({ ratingAtJoin: 1900, ratingPeak90: 2050, band: '2000+' });
	});

	it('follows the configured bands of the season', () => {
		db.$client.exec(
			`UPDATE season SET config = '{"bands":[{"key":"low","min":0,"max":1499},{"key":"high","min":1500,"max":null}]}'`
		);
		addUser(db, 'alice');
		expect(join()).toMatchObject({ band: 'high' });
	});
});

describe('idempotence and status', () => {
	it('joining twice is a no-op with one participant row and one audit entry', () => {
		addUser(db, 'alice');
		join();
		expect(join()).toMatchObject({ ok: true, changed: false, status: 'active' });
		expect(db.select().from(seasonParticipant).all()).toHaveLength(1);
		expect(auditActions(db)).toEqual(['participation.join']);
	});

	it('a removed player cannot simply join again', () => {
		addUser(db, 'alice');
		join();
		leaveSeason(db, { seasonId: SEASON_ID, userId: 'alice' }, NOW);
		expect(join()).toEqual({ ok: false, error: 'not_allowed' });
	});

	it('approval moves pending to active once (CAS), refreshing the allow-lists', () => {
		db.$client.exec("UPDATE season SET registration = 'approval'");
		addUser(db, 'alice');
		addTournament(db, 'up1');
		addTournament(db, 'past', { startsAt: NOW - DAY });
		addTournament(db, 'manual', { createdByPortal: false });
		join();
		expect(
			approveParticipant(db, { seasonId: SEASON_ID, userId: 'alice' }, 'admin', NOW)
		).toEqual({
			ok: true,
			changed: true,
			refreshAllowList: ['up1']
		});
		expect(participant('alice')?.status).toBe('active');
		expect(
			approveParticipant(db, { seasonId: SEASON_ID, userId: 'alice' }, 'admin', NOW)
		).toMatchObject({
			ok: true,
			changed: false
		});
		expect(
			approveParticipant(db, { seasonId: SEASON_ID, userId: 'zed' }, 'admin', NOW)
		).toEqual({
			ok: false,
			error: 'not_participant'
		});
		db.$client.exec("UPDATE season_participant SET status = 'removed'");
		expect(
			approveParticipant(db, { seasonId: SEASON_ID, userId: 'alice' }, 'admin', NOW)
		).toEqual({
			ok: false,
			error: 'not_pending'
		});
		expect(auditActions(db)).toEqual(['participation.join', 'participation.approve']);
	});

	it('getMyParticipation reports the next step', () => {
		addUser(db, 'alice');
		expect(getMyParticipation(db, { seasonId: SEASON_ID, userId: 'alice' }, NOW)).toBeNull();
		join();
		const step = () => getMyParticipation(db, { seasonId: SEASON_ID, userId: 'alice' }, NOW);
		expect(step()).toMatchObject({
			status: 'active',
			inTeam: false,
			nextStep: 'participation.next.join_team'
		});
		addTeamMember(db, 'alice');
		expect(step()).toMatchObject({ inTeam: true, nextStep: 'participation.next.play' });
		addRules(db, 'v2', { material: true, effectiveAt: NOW - HOUR });
		expect(step()).toMatchObject({
			needsReacceptance: true,
			nextStep: 'participation.next.accept_rules'
		});
		db.$client.exec("UPDATE season_participant SET status = 'pending'");
		expect(step()?.nextStep).toBe('participation.next.accept_rules');
		db.$client.exec("UPDATE season_participant SET status = 'dq'");
		expect(step()?.nextStep).toBe('participation.next.disqualified');
		db.$client.exec("UPDATE season_participant SET status = 'removed'");
		expect(step()?.nextStep).toBe('participation.next.removed');
	});

	it('lists participants by status', () => {
		addUser(db, 'alice');
		addUser(db, 'bob');
		addParticipant(db, 'alice', 'active');
		addParticipant(db, 'bob', 'pending');
		expect(listParticipants(db, SEASON_ID, 'pending').map((p) => p.userId)).toEqual(['bob']);
		expect(listParticipants(db, SEASON_ID)).toHaveLength(2);
	});
});

describe('leaving and removal', () => {
	beforeEach(() => {
		addUser(db, 'alice');
		addUser(db, 'bob');
		addTeamMember(db, 'alice');
		addParticipant(db, 'alice');
		addParticipant(db, 'bob');
		addTournament(db, 'up1');
	});
	const kicks = () =>
		db.select().from(organizerIntent).where(eq(organizerIntent.kind, 'kick_member')).all();

	it('removal marks the player, queues the team kick and lists tournaments to refresh', () => {
		const result = removeParticipant(
			db,
			{ seasonId: SEASON_ID, userId: 'alice', reason: 'alt account' },
			'admin',
			NOW
		);
		expect(result).toMatchObject({ ok: true, changed: true });
		expect(participant('alice')).toMatchObject({ status: 'removed', reason: 'alt account' });
		const [kick] = kicks();
		expect(kick).toMatchObject({ status: 'planned', createdBy: 'admin', seasonId: SEASON_ID });
		expect(kick?.payload).toEqual({ teamId: TEAM, userId: 'alice' });
		expect(result).toMatchObject({
			followUp: { kickIntentId: kick?.id, refreshAllowList: ['up1'] }
		});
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
		const input = { seasonId: SEASON_ID, userId: 'alice', reason: 'x' };
		removeParticipant(db, input, 'admin', NOW);
		expect(removeParticipant(db, input, 'admin', NOW)).toMatchObject({
			ok: true,
			changed: false
		});
		expect(kicks()).toHaveLength(1);
		expect(auditActions(db)).toEqual(['participation.remove']);
	});

	it('does not kick someone who is not in the team, or who plays another season of it', () => {
		removeParticipant(db, { seasonId: SEASON_ID, userId: 'bob', reason: 'x' }, 'admin', NOW);
		expect(kicks()).toEqual([]);
		addSeason(db, { id: 'season-2', startsAt: NOW + 100 * DAY, endsAt: NOW + 200 * DAY });
		addParticipant(db, 'alice', 'active', 'season-2');
		removeParticipant(db, { seasonId: SEASON_ID, userId: 'alice', reason: 'x' }, 'admin', NOW);
		expect(kicks()).toEqual([]);
	});

	it('needs a reason, a participant and a season that is not final', () => {
		const base = { seasonId: SEASON_ID, userId: 'alice' };
		expect(removeParticipant(db, { ...base, reason: ' ' }, 'admin', NOW)).toMatchObject({
			error: 'invalid_input'
		});
		expect(
			removeParticipant(db, { ...base, userId: 'zed', reason: 'x' }, 'admin', NOW)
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
		db.$client.exec("UPDATE season_participant SET status = 'dq' WHERE user_id = 'alice'");
		expect(
			removeParticipant(
				db,
				{ seasonId: SEASON_ID, userId: 'alice', reason: 'x' },
				'admin',
				NOW
			)
		).toEqual({ ok: false, error: 'already_dq' });
	});

	it('leaving records reason left and audits as the player', () => {
		const result = leaveSeason(db, { seasonId: SEASON_ID, userId: 'alice' }, NOW);
		expect(result).toMatchObject({ ok: true, changed: true });
		expect(participant('alice')).toMatchObject({ status: 'removed', reason: 'left' });
		expect(kicks()).toHaveLength(1);
		expect(auditActions(db)).toEqual(['participation.leave']);
		expect(db.select().from(appeal).all()).toEqual([]);
	});
});
