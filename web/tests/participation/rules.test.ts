import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Db } from '../../src/lib/server/db/connection.ts';
import { auditLog, rulesVersion, seasonParticipant, user } from '../../src/lib/server/db/schema.ts';
import {
	acceptPlatformRules,
	acceptRules,
	getCurrentRules,
	joinSeason,
	needsReacceptance,
	publishRulesVersion
} from '../../src/lib/server/participation/index.ts';
import {
	DAY,
	NOW,
	SEASON_ID,
	addParticipant,
	addRules,
	addSeason,
	addUser,
	auditActions,
	newDb
} from './helpers.ts';

const ALICE = 1;

let db: Db;
beforeEach(() => {
	db = newDb();
	addSeason(db);
});
afterEach(() => db.$client.close());

const accountRules = (id: number) =>
	db
		.select({ rulesVersion: user.rulesVersion, rulesAcceptedAt: user.rulesAcceptedAt })
		.from(user)
		.where(eq(user.id, id))
		.get();

const lastAuditPayload = (): unknown => db.select().from(auditLog).all().at(-1)?.payload;

const publish = (over: Record<string, unknown> = {}) =>
	publishRulesVersion(
		db,
		{
			textVi: 'Điều lệ mới',
			textEn: 'New rules',
			changelog: 'what changed',
			effectiveAt: NOW + DAY,
			material: false,
			...over
		},
		'admin',
		NOW
	);

describe('publishRulesVersion', () => {
	it('numbers versions monotonically and audits each', () => {
		expect(publish()).toEqual({ ok: true, version: 'v1' });
		expect(publish({ effectiveAt: NOW + 2 * DAY })).toEqual({ ok: true, version: 'v2' });
		expect(publish({ effectiveAt: NOW + 2 * DAY })).toEqual({ ok: true, version: 'v3' });
		expect(auditActions(db)).toEqual(['rules.publish', 'rules.publish', 'rules.publish']);
	});

	it('refuses to backdate (before now), but accepts now exactly', () => {
		expect(publish({ effectiveAt: NOW - 1 })).toEqual({ ok: false, error: 'backdated' });
		expect(publish({ effectiveAt: NOW })).toMatchObject({ ok: true });
	});

	it('refuses an effective time before an earlier version', () => {
		publish({ effectiveAt: NOW + 5 * DAY });
		expect(publish({ effectiveAt: NOW + DAY })).toEqual({
			ok: false,
			error: 'older_than_current'
		});
		expect(db.select().from(rulesVersion).all()).toHaveLength(1);
	});

	it('needs both languages, and a changelog for a material change', () => {
		expect(publish({ textEn: '  ' })).toMatchObject({ ok: false, error: 'invalid_input' });
		expect(publish({ material: true, changelog: '' })).toEqual({
			ok: false,
			error: 'changelog_required'
		});
		expect(auditActions(db)).toEqual([]);
	});
});

describe('current rules and re-acceptance', () => {
	it('the current version is the latest one already effective', () => {
		expect(getCurrentRules(db, NOW)).toBeNull();
		addRules(db, 'v1', { effectiveAt: NOW - 10 * DAY });
		addRules(db, 'v2', { effectiveAt: NOW - DAY });
		addRules(db, 'v3', { effectiveAt: NOW + DAY });
		expect(getCurrentRules(db, NOW)?.version).toBe('v2');
		expect(getCurrentRules(db, NOW + 2 * DAY)?.version).toBe('v3');
	});

	it('only a material, effective, newer version asks for acceptance again', () => {
		addRules(db, 'v1', { effectiveAt: NOW - 10 * DAY });
		addRules(db, 'v2', { effectiveAt: NOW - 5 * DAY, material: false });
		addRules(db, 'v3', { effectiveAt: NOW + DAY, material: true });
		expect(needsReacceptance(db, { rulesVersionAccepted: 'v1' }, NOW)).toBe(false);
		expect(needsReacceptance(db, { rulesVersionAccepted: 'v1' }, NOW + 2 * DAY)).toBe(true);
		expect(needsReacceptance(db, { rulesVersionAccepted: 'v3' }, NOW + 2 * DAY)).toBe(false);
		expect(needsReacceptance(db, { rulesVersionAccepted: null }, NOW + 2 * DAY)).toBe(true);
	});

	it('acceptRules stores version and time once and audits it', () => {
		addUser(db, ALICE);
		addRules(db, 'v1', { effectiveAt: NOW - 10 * DAY });
		addRules(db, 'v2', { effectiveAt: NOW - DAY, material: true });
		addParticipant(db, ALICE);
		const accept = (version: string) =>
			acceptRules(db, { seasonId: SEASON_ID, userId: ALICE, version }, NOW);
		expect(accept('v1')).toEqual({ ok: false, error: 'not_current' });
		expect(accept('v2')).toEqual({ ok: true, changed: true });
		expect(accept('v2')).toEqual({ ok: true, changed: false });
		const row = db
			.select()
			.from(seasonParticipant)
			.where(eq(seasonParticipant.userId, ALICE))
			.get();
		expect(row).toMatchObject({ rulesVersionAccepted: 'v2', rulesAcceptedAt: NOW });
		expect(needsReacceptance(db, row!, NOW)).toBe(false);
		expect(auditActions(db)).toEqual(['rules.accept']);
	});

	it('acceptRules records the version on the account as well, in the same transaction', () => {
		addRules(db, 'v1', { effectiveAt: NOW - 10 * DAY });
		addRules(db, 'v2', { effectiveAt: NOW - DAY, material: true });
		addUser(db, ALICE, { rulesVersion: 'v1' });
		addParticipant(db, ALICE);
		expect(acceptRules(db, { seasonId: SEASON_ID, userId: ALICE, version: 'v2' }, NOW)).toEqual(
			{
				ok: true,
				changed: true
			}
		);
		expect(accountRules(ALICE)).toEqual({ rulesVersion: 'v2', rulesAcceptedAt: NOW });
		expect(lastAuditPayload()).toEqual({
			seasonId: SEASON_ID,
			version: 'v2',
			previous: null,
			accountPrevious: 'v1'
		});
	});

	it('acceptRules still brings a stale account up to date when the participant is current', () => {
		addUser(db, ALICE, { rulesVersion: null });
		addRules(db, 'v1');
		db.insert(seasonParticipant)
			.values({
				seasonId: SEASON_ID,
				userId: ALICE,
				joinedAt: NOW - DAY,
				status: 'active',
				rulesVersionAccepted: 'v1',
				rulesAcceptedAt: NOW - DAY
			})
			.run();
		const accept = () =>
			acceptRules(db, { seasonId: SEASON_ID, userId: ALICE, version: 'v1' }, NOW);
		expect(accept()).toEqual({ ok: true, changed: true });
		expect(accountRules(ALICE)?.rulesVersion).toBe('v1');
		expect(accept()).toEqual({ ok: true, changed: false });
		expect(auditActions(db)).toEqual(['rules.accept']);
	});

	it('acceptPlatformRules: the current version only, once, audited, outside any season', () => {
		addRules(db, 'v1', { effectiveAt: NOW - 10 * DAY });
		addRules(db, 'v2', { effectiveAt: NOW - DAY, material: true });
		addUser(db, ALICE, { rulesVersion: 'v1' });
		expect(acceptPlatformRules(db, ALICE, 'v1', NOW)).toEqual({
			ok: false,
			error: 'not_current'
		});
		expect(acceptPlatformRules(db, 99, 'v2', NOW)).toEqual({
			ok: false,
			error: 'unknown_user'
		});
		expect(auditActions(db)).toEqual([]);
		expect(acceptPlatformRules(db, ALICE, 'v2', NOW)).toEqual({ ok: true, changed: true });
		expect(acceptPlatformRules(db, ALICE, 'v2', NOW + 1)).toEqual({ ok: true, changed: false });
		expect(accountRules(ALICE)).toEqual({ rulesVersion: 'v2', rulesAcceptedAt: NOW });
		expect(auditActions(db)).toEqual(['rules.accept']);
		expect(lastAuditPayload()).toEqual({ seasonId: null, version: 'v2', previous: 'v1' });
		expect(needsReacceptance(db, { rulesVersionAccepted: 'v2' }, NOW)).toBe(false);
	});

	it('joining a season with the rules accepted records them on the account', () => {
		addUser(db, ALICE, { rulesVersion: null });
		addRules(db, 'v1');
		expect(
			joinSeason(db, { seasonId: SEASON_ID, userId: ALICE, acceptedRulesVersion: 'v1' }, NOW)
		).toMatchObject({ ok: true });
		expect(accountRules(ALICE)).toEqual({ rulesVersion: 'v1', rulesAcceptedAt: NOW });
	});

	it('only a pending or active participant can accept', () => {
		addUser(db, ALICE);
		addRules(db, 'v1');
		expect(acceptRules(db, { seasonId: SEASON_ID, userId: ALICE, version: 'v1' }, NOW)).toEqual(
			{
				ok: false,
				error: 'not_participant'
			}
		);
		addParticipant(db, ALICE, 'removed');
		expect(acceptRules(db, { seasonId: SEASON_ID, userId: ALICE, version: 'v1' }, NOW)).toEqual(
			{
				ok: false,
				error: 'not_active'
			}
		);
	});
});
