import { describe, expect, it } from 'vitest';
import {
	ALWAYS_EDITABLE,
	SECTIONS,
	registrationAllowed
} from '../../src/lib/features/admin/seasons/form.ts';
import {
	defaultValues,
	patchFromValues
} from '../../src/lib/features/admin/seasons/form.server.ts';
import {
	APPEAL_STATUS_KEYS,
	FLAG_STATUS_KEYS,
	INTENT_STATUS_KEYS,
	INVITE_STATE_KEYS,
	PARTICIPANT_STATUS_KEYS,
	REGISTRATION_KEYS,
	SEASON_STATUS_KEYS,
	TOURNAMENT_STATUS_KEYS,
	listQuery,
	pageHref,
	statusLabel
} from '../../src/lib/features/admin/seasons/common.ts';
import {
	PENDING_KEYS,
	PLAN_ERROR_KEYS,
	formatClock
} from '../../src/lib/features/admin/seasons/plan.ts';
import {
	CHECKLIST,
	METRICS,
	ageDays,
	checklistOf,
	percent,
	seconds,
	stdSeconds,
	type FinaliseBlock
} from '../../src/lib/features/admin/review/model.ts';
import { en } from '../../src/lib/i18n/locales/en.ts';
import { vi } from '../../src/lib/i18n/locales/vi.ts';
import {
	awardFormSchema,
	confirmSchema,
	inviteFormSchema,
	seasonFormSchema,
	tieFormSchema
} from '../../src/lib/schemas/admin-season.ts';
import { DEFAULT_SEASON_CONFIG } from '../../src/lib/server/season/index.ts';
import { mergeConfig } from '../../src/lib/server/seasons/index.ts';
import { schemaMessages } from '../../src/lib/features/admin/seasons/common.ts';
import { translate } from '../../src/lib/i18n/index.ts';
import { NOW } from './helpers.ts';

const m = schemaMessages((key) => translate('en', key));

describe('confirmation forms', () => {
	it('ask exactly for what the action needs', () => {
		const reason = confirmSchema({ reason: true }, m);
		expect(reason.safeParse({ reason: 'ok' }).success).toBe(false);
		expect(reason.safeParse({ reason: '  fine reason ' }).success).toBe(true);
		expect(reason.safeParse({ reason: 'x'.repeat(501) }).success).toBe(false);
		const full = confirmSchema({ reason: true, code: true, understood: true }, m);
		const valid = { reason: 'because', stepUpCode: '123 456', understood: true };
		expect(full.safeParse(valid).success).toBe(true);
		expect(full.safeParse({ ...valid, stepUpCode: '12345' }).success).toBe(false);
		expect(full.safeParse({ ...valid, stepUpCode: 'abcdef' }).success).toBe(false);
		expect(full.safeParse({ ...valid, understood: false }).success).toBe(false);
		expect(full.safeParse({ reason: 'because' }).success).toBe(false);
		expect(confirmSchema({}, m).safeParse({}).success).toBe(true);
	});

	it('say what is wrong in the language they were built with', () => {
		const result = confirmSchema({ code: true }, m).safeParse({ stepUpCode: 'x' });
		expect(result.success ? '' : result.error.issues[0]!.message).toBe(m.code);
		expect(m.code).toMatch(/6-digit/);
		const vietnamese = schemaMessages((key) => translate('vi', key));
		expect(vietnamese.code).toMatch(/6 chữ số/);
	});

	it('validate the invitation, tie and award forms', () => {
		expect(inviteFormSchema(m).safeParse({ maxUses: 5, expiresAt: '' }).success).toBe(true);
		expect(inviteFormSchema(m).safeParse({ expiresAt: '2027-01-02T10:00' }).success).toBe(true);
		expect(inviteFormSchema(m).safeParse({ maxUses: 0, expiresAt: '' }).success).toBe(false);
		expect(inviteFormSchema(m).safeParse({ expiresAt: 'tomorrow' }).success).toBe(false);
		expect(
			tieFormSchema(m).safeParse({ kind: 'playoff', order: 'a,b', note: 'link' }).success
		).toBe(true);
		expect(tieFormSchema(m).safeParse({ kind: 'coin', order: '', note: 'link' }).success).toBe(
			false
		);
		expect(
			awardFormSchema(m).safeParse({
				userId: 'u1',
				rank: '2',
				shared: false,
				reason: 'forfeit',
				stepUpCode: '123456'
			}).success
		).toBe(true);
		expect(
			awardFormSchema(m).safeParse({
				userId: 'u1',
				rank: '4',
				shared: false,
				reason: 'forfeit',
				stepUpCode: '123456'
			}).success
		).toBe(false);
	});
});

describe('the season form', () => {
	it('accepts the defaults and maps them onto the stored config unchanged', () => {
		const values = defaultValues(NOW, null);
		expect(seasonFormSchema(m).safeParse(values).success).toBe(false); // name and team are blank
		expect(
			seasonFormSchema(m).safeParse({ ...values, name: 'Winter', teamId: 'team-1' }).success
		).toBe(true);
		const patch = patchFromValues(values);
		expect(patch.ok).toBe(true);
		if (!patch.ok) return;
		const merged = mergeConfig(null, patch.patch);
		expect(merged.ok).toBe(true);
		if (!merged.ok) return;
		const { resolved } = merged;
		expect(resolved.pointsTable).toEqual(DEFAULT_SEASON_CONFIG.pointsTable);
		expect(resolved.bestN).toBe(DEFAULT_SEASON_CONFIG.bestN);
		expect(resolved.eligibility).toEqual(DEFAULT_SEASON_CONFIG.eligibility);
		expect(resolved.finalMonthRequirement).toEqual(DEFAULT_SEASON_CONFIG.finalMonthRequirement);
		expect(resolved.closingCapMs).toBe(DEFAULT_SEASON_CONFIG.closingCapMs);
		expect(resolved.bands).toEqual(DEFAULT_SEASON_CONFIG.bands);
		const templates = (
			merged.stored as { templates: { arena: { weekdays: number[]; startMinute: number } } }
		).templates;
		expect(templates.arena.weekdays).toEqual([3, 6]);
		expect(templates.arena.startMinute).toBe(20 * 60 + 30);
	});

	it('reports a list it cannot read instead of guessing, and rejects a bad time', () => {
		const values = defaultValues(NOW, null);
		expect(patchFromValues({ ...values, pointsTable: 'a, b' })).toEqual({
			ok: false,
			field: 'pointsTable'
		});
		expect(patchFromValues({ ...values, bands: 'only-a-name' })).toEqual({
			ok: false,
			field: 'bands'
		});
		expect(seasonFormSchema(m).safeParse({ ...values, startsAt: '31/12/2026' }).success).toBe(
			false
		);
		expect(seasonFormSchema(m).safeParse({ ...values, arenaTime: '25:00' }).success).toBe(
			false
		);
		expect(seasonFormSchema(m).safeParse({ ...values, registration: 'secret' }).success).toBe(
			false
		);
	});

	it('turns the templates off and reads a pinned swiss start as an ICT time', () => {
		const values = defaultValues(NOW, null);
		const off = patchFromValues({ ...values, arenaEnabled: false, swissEnabled: false });
		expect(off.ok && off.patch.templates).toEqual({ arena: null, swiss: null });
		const pinned = patchFromValues({ ...values, swissStartsAt: '2027-02-27T20:30' });
		expect(pinned.ok && pinned.patch.templates?.swiss?.startsAt).toBe(
			Date.UTC(2027, 1, 27, 13, 30)
		);
	});

	it('lists every field once, each with a label and an explanation in both languages', () => {
		const names = SECTIONS.flatMap((s) => s.fields.map((f) => f.name));
		expect(new Set(names).size).toBe(names.length);
		const keys = [
			...names.flatMap((name) => [`adminseason.f.${name}`, `adminseason.f.${name}.hint`]),
			'adminseason.f.arenaDays',
			'adminseason.f.arenaDays.hint',
			'adminseason.f.arenaEnabled',
			'adminseason.f.swissEnabled',
			...SECTIONS.flatMap((s) => [`adminseason.sec.${s.id}`, `adminseason.sec.${s.id}.desc`])
		];
		for (const key of keys) {
			expect(Object.hasOwn(en, key), `en ${key}`).toBe(true);
			expect(Object.hasOwn(vi, key), `vi ${key}`).toBe(true);
		}
		expect(ALWAYS_EDITABLE).toEqual(['name', 'registration']);
	});

	it('lets a live season only loosen its registration', () => {
		expect(registrationAllowed('approval', 'open')).toBe(true);
		expect(registrationAllowed('approval', 'approval')).toBe(true);
		expect(registrationAllowed('approval', 'invite_only')).toBe(false);
		expect(registrationAllowed('open', 'approval')).toBe(false);
	});
});

describe('the finalise checklist', () => {
	const ALL: FinaliseBlock[] = [
		'not_in_review',
		'not_frozen',
		'review_window_not_elapsed',
		'review_window_too_short',
		'tournament_not_settled',
		'final_resync_not_recent',
		'top_profiles_not_checked',
		'top_profiles_not_recent',
		'bracket_pending',
		'appeals_open',
		'podium_unresolved'
	];

	it('puts every guard reason on exactly one row and passes when there is none', () => {
		const covered = CHECKLIST.flatMap((row) => [...row.blocks]);
		expect([...covered].sort()).toEqual([...ALL].sort());
		expect(checklistOf([]).every((row) => row.ok)).toBe(true);
		const failing = checklistOf(['final_resync_not_recent', 'podium_unresolved']);
		expect(failing.filter((row) => !row.ok).map((row) => row.id)).toEqual(['resync', 'ties']);
		expect(failing.find((row) => row.id === 'resync')?.blocks).toEqual([
			'final_resync_not_recent'
		]);
	});

	it('has the words for every reason and every row, in both languages', () => {
		for (const block of ALL) {
			expect(Object.hasOwn(vi, `adminseason.review.block.${block}`), block).toBe(true);
			expect(Object.hasOwn(en, `adminseason.review.block.${block}`), block).toBe(true);
		}
		for (const row of CHECKLIST)
			expect(Object.hasOwn(en, `adminseason.review.check.${row.id}`)).toBe(true);
		for (const id of METRICS) {
			for (const suffix of ['', '.hint', '.look']) {
				expect(
					Object.hasOwn(en, `adminseason.report.m.${id}${suffix}`),
					`${id}${suffix}`
				).toBe(true);
			}
		}
	});

	it('formats the report’s numbers', () => {
		expect(seconds(3456)).toBe('3.5');
		expect(seconds(null)).toBe('-');
		expect(stdSeconds(4_000_000)).toBe('2.0');
		expect(percent(0.3333)).toBe('33%');
		expect(ageDays(NOW - 3 * 86_400_000, NOW)).toBe(3);
		expect(ageDays(null, NOW)).toBeNull();
	});
});

describe('words and links', () => {
	it('has a label for every status and reason the console can meet', () => {
		for (const keys of [
			SEASON_STATUS_KEYS,
			PARTICIPANT_STATUS_KEYS,
			REGISTRATION_KEYS,
			INTENT_STATUS_KEYS,
			TOURNAMENT_STATUS_KEYS,
			APPEAL_STATUS_KEYS,
			FLAG_STATUS_KEYS,
			INVITE_STATE_KEYS,
			PLAN_ERROR_KEYS,
			PENDING_KEYS
		]) {
			for (const key of Object.values(keys)) {
				expect(Object.hasOwn(en, key), key).toBe(true);
				expect(Object.hasOwn(vi, key), key).toBe(true);
			}
		}
		expect(statusLabel((key) => en[key], SEASON_STATUS_KEYS, 'review')).toBe('In review');
		expect(statusLabel((key) => en[key], SEASON_STATUS_KEYS, 'weird')).toBe('weird');
	});

	it('words every refusal code a service can return', () => {
		const codes = [
			'invalid_input',
			'invalid_window',
			'invalid_config',
			'unknown_rules_version',
			'team_in_use',
			'unknown_season',
			'season_final',
			'field_locked',
			'registration_not_loosenable',
			'tournaments_outside_window',
			'conflict',
			'expired_already',
			'unknown_invite',
			'sync_not_running',
			'unknown_intent',
			'not_retryable',
			'not_participant',
			'not_pending',
			'already_dq',
			'recompute_failed',
			'not_excluded',
			'unknown_appeal',
			'not_open',
			'not_accepted',
			'followup_done',
			'followup_changed',
			'unknown_report',
			'finalise_blocked',
			'already_final',
			'invalid_scoring',
			'unknown_player',
			'no_active_trophy',
			'not_in_review',
			'no_tie',
			'not_final',
			'rank_taken',
			'already_holds',
			'generic'
		];
		for (const code of codes) {
			expect(Object.hasOwn(vi, `adminseason.err.${code}`), code).toBe(true);
			expect(Object.hasOwn(en, `adminseason.err.${code}`), code).toBe(true);
		}
	});

	it('builds list queries and page links without empty values, keeping the language', () => {
		expect(listQuery({ season: 's1', status: '', page: 2, q: null })).toBe('?season=s1&page=2');
		expect(listQuery({})).toBe('');
		expect(pageHref('/admin/participants', { season: 's1' }, 'en')).toBe(
			'/admin/participants?season=s1&lang=en'
		);
		expect(pageHref('/admin/seasons', {}, 'vi')).toBe('/admin/seasons');
		expect(formatClock(300, 0)).toBe('5+0');
		expect(formatClock(15, 1)).toBe('0.25+1');
	});
});
