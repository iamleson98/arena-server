import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Db } from '../../src/lib/server/db/connection.ts';
import { season, seasonInvite } from '../../src/lib/server/db/schema.ts';
import { DEFAULT_BANDS, DEFAULT_SEASON_CONFIG } from '../../src/lib/server/season/index.ts';
import {
	DEFAULT_TEMPLATES,
	createInvite,
	createSeason,
	effectiveConfig,
	getSeasonOverview,
	listInvites,
	listSeasons,
	mergeConfig,
	revokeInvite,
	updateSeason,
	type CreateSeasonInput
} from '../../src/lib/server/seasons/index.ts';
import {
	DAY,
	HOUR,
	NOW,
	TEAM,
	addParticipant,
	addRules,
	addTournament,
	addUser,
	auditActions,
	dumpAll,
	newDb
} from '../participation/helpers.ts';

let db: Db;
beforeEach(() => {
	db = newDb();
	addRules(db, 'v1');
});
afterEach(() => db.$client.close());

const input = (over: Partial<CreateSeasonInput> = {}): CreateSeasonInput => ({
	name: 'Season 2026',
	startsAt: NOW + 7 * DAY,
	endsAt: NOW + 90 * DAY,
	teamId: TEAM,
	...over
});
const create = (over: Partial<CreateSeasonInput> = {}) =>
	createSeason(db, input(over), 'admin', NOW);
const made = (over: Partial<CreateSeasonInput> = {}): string => {
	const result = create(over);
	if (!result.ok) throw new Error(`create: ${result.error} ${result.issues?.join()}`);
	return result.seasonId;
};
const row = (id: string) =>
	db
		.select()
		.from(season)
		.all()
		.find((s) => s.id === id)!;

describe('createSeason', () => {
	it('stores a scheduled season with the defaults merged in and the current rules', () => {
		const id = made({ config: { bestN: 6, eligibility: { minRatedGames: 30 } } });
		const stored = row(id);
		expect(stored).toMatchObject({
			status: 'scheduled',
			registration: 'open',
			perfs: ['blitz'],
			rulesVersion: 'v1',
			teamId: TEAM,
			frozenAt: null,
			reviewEndsAt: null
		});
		expect(stored.config).toMatchObject({
			bestN: 6,
			fieldScaleK: 30,
			minField: 8,
			swissMultiplier: 1.5,
			weeklyCap: 3,
			minCountedTournaments: 4,
			reviewHoldDays: 7,
			berserkable: false,
			bands: DEFAULT_BANDS,
			templates: DEFAULT_TEMPLATES,
			eligibility: {
				minAccountAgeMs: 14 * DAY,
				minRatedGames: 30,
				requireRulesAccepted: true
			}
		});
		expect(stored.config).not.toHaveProperty('registration');
		expect(stored.config).not.toHaveProperty('perfScope');
		expect(effectiveConfig(stored)).toMatchObject({
			...DEFAULT_SEASON_CONFIG,
			bestN: 6,
			perfScope: ['blitz'],
			eligibility: { minRatedGames: 30, minAccountAgeMs: 14 * DAY }
		});
		expect(auditActions(db)).toEqual(['season.create']);
	});

	it('takes an explicit registration mode, perfs and rules version', () => {
		addRules(db, 'v0');
		const id = made({
			registration: 'invite_only',
			perfs: ['rapid', 'blitz'],
			rulesVersion: 'v0'
		});
		expect(row(id)).toMatchObject({
			registration: 'invite_only',
			perfs: ['rapid', 'blitz'],
			rulesVersion: 'v0'
		});
		expect(create({ rulesVersion: 'v99' })).toEqual({
			ok: false,
			error: 'unknown_rules_version'
		});
	});

	it.each<[string, Record<string, unknown>]>([
		['an unknown key', { bestm: 3 }],
		['a wrong type', { bestN: '8' }],
		['a non-positive best-N', { bestN: 0 }],
		['a swiss weight below the arena weight', { swissMultiplier: 0.5 }],
		['a points table that increases', { pointsTable: [1, 2] }],
		[
			'bands with a gap',
			{
				bands: [
					{ key: 'a', min: 0, max: 10 },
					{ key: 'b', min: 20, max: null }
				]
			}
		],
		['an invalid template', { templates: { arena: null, swiss: { name: 'x' } } }],
		['a nested unknown key', { eligibility: { minAge: 1 } }]
	])('rejects %s in the config', (_name, config) => {
		const result = create({ config });
		expect(result).toMatchObject({ ok: false });
		expect((result as { issues?: string[] }).issues?.length).toBeGreaterThan(0);
		expect(db.select().from(season).all()).toEqual([]);
		expect(auditActions(db)).toEqual([]);
	});

	it('checks the window', () => {
		for (const over of [
			{ startsAt: NOW + 10 * DAY, endsAt: NOW + 5 * DAY },
			{ startsAt: NOW + DAY, endsAt: NOW + DAY + HOUR },
			{ startsAt: NOW, endsAt: NOW + 500 * DAY },
			{ startsAt: NOW - 40 * DAY, endsAt: NOW - 5 * DAY }
		]) {
			expect(create(over)).toEqual({ ok: false, error: 'invalid_window' });
		}
	});

	it('refuses a bad name or team and a team already busy over an overlapping window', () => {
		expect(create({ name: 'x' })).toMatchObject({ ok: false, error: 'invalid_input' });
		expect(create({ teamId: 'bad id!' })).toMatchObject({ ok: false, error: 'invalid_input' });
		made();
		expect(create({ startsAt: NOW + 30 * DAY, endsAt: NOW + 120 * DAY })).toEqual({
			ok: false,
			error: 'team_in_use'
		});
		expect(create({ startsAt: NOW + 91 * DAY, endsAt: NOW + 180 * DAY })).toMatchObject({
			ok: true
		});
		expect(create({ teamId: 'another-team' })).toMatchObject({ ok: true });
	});

	it('merges a patch over a stored config without losing the rest', () => {
		const base = mergeConfig(null, {});
		if (!base.ok) throw new Error('base');
		const next = mergeConfig(base.stored, { finalMonthRequirement: { required: false } });
		expect(next).toMatchObject({ ok: true });
		expect((next as { stored: Record<string, unknown> }).stored.finalMonthRequirement).toEqual({
			required: false,
			windowMs: 30 * DAY
		});
	});
});

describe('updateSeason', () => {
	it('edits everything while scheduled and audits the diff', () => {
		const id = made();
		const result = updateSeason(
			db,
			id,
			{ name: 'Renamed', registration: 'approval', config: { bestN: 5 } },
			'admin',
			NOW
		);
		expect(result).toMatchObject({
			ok: true,
			changed: true,
			changes: {
				name: { from: 'Season 2026', to: 'Renamed' },
				registration: { from: 'open', to: 'approval' },
				'config.bestN': { from: 8, to: 5 }
			}
		});
		expect(row(id)).toMatchObject({ name: 'Renamed', registration: 'approval' });
		expect(row(id).config.bestN).toBe(5);
		expect(auditActions(db)).toEqual(['season.create', 'season.update']);
	});

	it('an unchanged patch is a no-op without an audit row', () => {
		const id = made();
		expect(
			updateSeason(db, id, { name: 'Season 2026', config: { bestN: 8 } }, 'admin', NOW)
		).toMatchObject({
			ok: true,
			changed: false
		});
		expect(auditActions(db)).toEqual(['season.create']);
	});

	it('validates the result like creation does', () => {
		const id = made();
		expect(updateSeason(db, id, { config: { bestN: 0 } }, 'admin', NOW)).toMatchObject({
			ok: false,
			error: 'invalid_config'
		});
		expect(updateSeason(db, id, { startsAt: NOW + 200 * DAY }, 'admin', NOW)).toEqual({
			ok: false,
			error: 'invalid_window'
		});
		expect(updateSeason(db, id, { rulesVersion: 'nope' }, 'admin', NOW)).toEqual({
			ok: false,
			error: 'unknown_rules_version'
		});
		expect(updateSeason(db, id, { bogus: 1 } as never, 'admin', NOW)).toMatchObject({
			error: 'invalid_input'
		});
		expect(updateSeason(db, 'missing', { name: 'Name' }, 'admin', NOW)).toEqual({
			ok: false,
			error: 'unknown_season'
		});
	});

	it('does not move the window away from existing tournaments, nor onto a busy team', () => {
		const id = made();
		addTournament(db, 't1', { seasonId: id, startsAt: NOW + 10 * DAY });
		expect(updateSeason(db, id, { startsAt: NOW + 20 * DAY }, 'admin', NOW)).toEqual({
			ok: false,
			error: 'tournaments_outside_window'
		});
		expect(updateSeason(db, id, { endsAt: NOW + 95 * DAY }, 'admin', NOW)).toMatchObject({
			ok: true
		});
		const other = made({ teamId: 'other', startsAt: NOW + 7 * DAY, endsAt: NOW + 90 * DAY });
		expect(updateSeason(db, other, { teamId: TEAM }, 'admin', NOW)).toEqual({
			ok: false,
			error: 'team_in_use'
		});
	});

	describe('after the season is live', () => {
		let id: string;
		beforeEach(() => {
			id = made({ registration: 'invite_only' });
			db.$client.exec("UPDATE season SET status = 'live'");
		});

		it('allows only the name and a registration mode that is not stricter', () => {
			expect(updateSeason(db, id, { name: 'Better name' }, 'admin', NOW)).toMatchObject({
				changed: true
			});
			expect(updateSeason(db, id, { registration: 'approval' }, 'admin', NOW)).toMatchObject({
				ok: true
			});
			expect(updateSeason(db, id, { registration: 'open' }, 'admin', NOW)).toMatchObject({
				ok: true
			});
			expect(updateSeason(db, id, { registration: 'approval' }, 'admin', NOW)).toEqual({
				ok: false,
				error: 'registration_not_loosenable'
			});
			expect(updateSeason(db, id, { registration: 'invite_only' }, 'admin', NOW)).toEqual({
				ok: false,
				error: 'registration_not_loosenable'
			});
			expect(row(id).registration).toBe('open');
		});

		it('locks scoring, window, team, perfs and rules', () => {
			const result = updateSeason(
				db,
				id,
				{ config: { bestN: 3 }, endsAt: NOW + 99 * DAY, name: 'ok' },
				'admin',
				NOW
			);
			expect(result).toEqual({
				ok: false,
				error: 'field_locked',
				issues: ['endsAt', 'config']
			});
			expect(row(id).name).toBe('Season 2026');
			expect(row(id).config.bestN).toBe(8);
		});

		it('refuses any edit once final', () => {
			db.$client.exec("UPDATE season SET status = 'final'");
			expect(updateSeason(db, id, { name: 'Late name' }, 'admin', NOW)).toEqual({
				ok: false,
				error: 'season_final'
			});
		});
	});
});

describe('listSeasons and overview', () => {
	it('lists the newest window first', () => {
		const a = made();
		const b = made({ teamId: 'other', startsAt: NOW + 20 * DAY, endsAt: NOW + 100 * DAY });
		expect(listSeasons(db).map((s) => s.id)).toEqual([b, a]);
	});

	it('summarises participants, tournaments, deadlines and freshness inputs', () => {
		const id = made();
		db.$client.exec("UPDATE season SET status = 'live', review_ends_at = " + (NOW + 120 * DAY));
		for (const [user, status, synced] of [
			['u1', 'active', NOW - HOUR],
			['u2', 'active', NOW - 7 * HOUR],
			['u3', 'pending', null],
			['u4', 'removed', null]
		] as const) {
			addUser(db, user, { lastProfileSyncAt: synced });
			addParticipant(db, user, status, id);
		}
		addTournament(db, 'created1', { seasonId: id, status: 'created' });
		addTournament(db, 'created2', { seasonId: id, status: 'created' });
		addTournament(db, 'done', { seasonId: id, status: 'finished' });
		const overview = getSeasonOverview(db, id, NOW)!;
		expect(overview).toMatchObject({
			status: 'live',
			participants: { active: 2, pending: 1, removed: 1 },
			tournaments: { created: 2, finished: 1 },
			freshness: { standingsComputedAt: null, liveComputedAt: null, staleProfiles: 2 },
			openAppeals: 0,
			openFlagReports: 0
		});
		expect(overview.nextTransitions).toEqual([
			{ to: 'closing', at: NOW + 90 * DAY, automatic: true },
			{
				to: 'review',
				at: NOW + 90 * DAY + DEFAULT_SEASON_CONFIG.closingCapMs,
				automatic: true
			},
			{ to: 'final', at: NOW + 120 * DAY, automatic: false }
		]);
		expect(getSeasonOverview(db, 'missing', NOW)).toBeNull();
	});
});

describe('invitations', () => {
	let id: string;
	beforeEach(() => {
		id = made({ registration: 'invite_only' });
	});

	it('returns the code once and stores only its hash', () => {
		const result = createInvite(
			db,
			{ seasonId: id, maxUses: 5, expiresAt: NOW + DAY },
			'admin',
			NOW
		);
		if (!result.ok) throw new Error('invite');
		expect(result.code).toMatch(/^[A-Za-z0-9_-]{16}$/);
		const stored = db.select().from(seasonInvite).get();
		expect(stored).toMatchObject({
			maxUses: 5,
			uses: 0,
			expiresAt: NOW + DAY,
			createdBy: 'admin'
		});
		expect(stored?.codeHash).toMatch(/^[0-9a-f]{64}$/);
		expect(dumpAll(db)).not.toContain(result.code);
		expect(JSON.stringify(listInvites(db, id, NOW))).not.toContain(result.code);
		expect(auditActions(db)).toContain('invite.create');
	});

	it('creates distinct codes', () => {
		const codes = new Set(
			Array.from({ length: 20 }, () => {
				const r = createInvite(db, { seasonId: id }, 'admin', NOW);
				if (!r.ok) throw new Error('invite');
				return r.code;
			})
		);
		expect(codes.size).toBe(20);
	});

	it('validates uses, expiry and the season', () => {
		expect(createInvite(db, { seasonId: id, maxUses: 0 }, 'admin', NOW)).toEqual({
			ok: false,
			error: 'invalid_input'
		});
		expect(createInvite(db, { seasonId: id, expiresAt: NOW }, 'admin', NOW)).toEqual({
			ok: false,
			error: 'expired_already'
		});
		expect(createInvite(db, { seasonId: 'missing' }, 'admin', NOW)).toEqual({
			ok: false,
			error: 'unknown_season'
		});
		db.$client.exec("UPDATE season SET status = 'final'");
		expect(createInvite(db, { seasonId: id }, 'admin', NOW)).toEqual({
			ok: false,
			error: 'season_final'
		});
	});

	it('lists the state of each invitation and revokes with an audit row', () => {
		const make = (input: { maxUses?: number; expiresAt?: number }) => {
			const r = createInvite(db, { seasonId: id, ...input }, 'admin', NOW - 2 * HOUR);
			if (!r.ok) throw new Error('invite');
			return r.inviteId;
		};
		const active = make({});
		const revoked = make({});
		const expired = make({ expiresAt: NOW - HOUR });
		const exhausted = make({ maxUses: 1 });
		db.$client.exec(`UPDATE season_invite SET uses = 1 WHERE id = '${exhausted}'`);
		expect(revokeInvite(db, revoked, 'admin', NOW)).toEqual({ ok: true, changed: true });
		expect(revokeInvite(db, 'missing', 'admin', NOW)).toEqual({
			ok: false,
			error: 'unknown_invite'
		});
		const states = Object.fromEntries(listInvites(db, id, NOW).map((i) => [i.id, i.state]));
		expect(states).toEqual({
			[active]: 'active',
			[revoked]: 'revoked',
			[expired]: 'expired',
			[exhausted]: 'exhausted'
		});
		expect(auditActions(db).filter((a) => a === 'invite.revoke')).toHaveLength(1);
	});
});
