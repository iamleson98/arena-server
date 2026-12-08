import { describe, expect, it } from 'vitest';
import {
	buildArenaForm,
	buildSwissForm,
	planTournament,
	type PlanError,
	type PlanInput,
	type SeasonRecord,
	type ValidatedPlan
} from '../../src/lib/server/organizer/index.ts';
import { arenaSpec, DAY, FIXTURE_NOW, swissSpec } from './harness.ts';

const MARKER = '[sa:01HZX3Q5N8M2V7K4R9T6W1Y0AB]';
const season = (overrides: Partial<SeasonRecord> = {}): SeasonRecord => ({
	id: 's1',
	teamId: 'arena-team',
	status: 'live',
	startsAt: FIXTURE_NOW - 30 * DAY,
	endsAt: FIXTURE_NOW + 30 * DAY,
	perfs: ['blitz'],
	config: {},
	...overrides
});
const input = (overrides: Partial<PlanInput> = {}): PlanInput => ({
	season: season(),
	spec: arenaSpec(),
	now: FIXTURE_NOW,
	scheduledStartsAt: [],
	quota: { public: 0, private: 0 },
	allowList: [],
	...overrides
});
const errorsOf = (overrides: Partial<PlanInput>): PlanError[] => {
	const result = planTournament(input(overrides));
	return result.ok ? [] : result.errors;
};
const planOf = (overrides: Partial<PlanInput> = {}): ValidatedPlan => {
	const result = planTournament(input(overrides));
	if (!result.ok) throw new Error(`plan refused: ${result.errors.join(',')}`);
	return result.plan;
};

describe('planTournament', () => {
	it('accepts a plain season arena and a swiss', () => {
		expect(planTournament(input()).ok).toBe(true);
		expect(planTournament(input({ spec: swissSpec() })).ok).toBe(true);
	});

	it('enforces the 3 h closing cap on the planned end', () => {
		const ends = FIXTURE_NOW + 30 * DAY;
		const late = arenaSpec({ startsAt: ends - 30 * 60_000, minutes: 60 }); // ends 30 min after ends_at
		expect(errorsOf({ spec: late })).toEqual([]);
		const tooLate = arenaSpec({ startsAt: ends - 60_000, minutes: 240 }); // ends > ends_at + 3 h
		expect(errorsOf({ spec: tooLate })).toContain('ends_after_cap');
	});

	it('refuses a start outside the season and in the past', () => {
		expect(errorsOf({ spec: arenaSpec({ startsAt: FIXTURE_NOW - 40 * DAY }) })).toContain(
			'starts_before_season'
		);
		expect(errorsOf({ spec: arenaSpec({ startsAt: FIXTURE_NOW + 31 * DAY }) })).toContain(
			'starts_after_season_end'
		);
		expect(errorsOf({ spec: arenaSpec({ startsAt: FIXTURE_NOW - 1000 }) })).toContain(
			'starts_in_past'
		);
	});

	it('refuses a closed season', () => {
		expect(errorsOf({ season: season({ status: 'review' }) })).toContain('season_closed');
	});

	it('enforces the weekly cap from the already scheduled tournaments', () => {
		const start = arenaSpec().startsAt;
		expect(errorsOf({ scheduledStartsAt: [start, start + 1000] })).toEqual([]);
		expect(errorsOf({ scheduledStartsAt: [start, start + 1000, start + 2000] })).toContain(
			'weekly_cap_reached'
		);
		expect(
			errorsOf({
				season: season({ config: { weeklyCap: 1 } }),
				scheduledStartsAt: [start]
			})
		).toContain('weekly_cap_reached');
	});

	it('uses the season config (invalid config refused) and the perf scope', () => {
		expect(errorsOf({ season: season({ config: { bestN: 0 } }) })).toContain('invalid_config');
		const rapid = arenaSpec({
			clock: { limitSeconds: 600, incrementSeconds: 0 },
			minutes: 120
		});
		expect(errorsOf({ spec: rapid })).toContain('perf_out_of_scope');
		expect(
			errorsOf({ spec: rapid, season: season({ config: { perfScope: ['rapid'] } }) })
		).toEqual([]);
	});

	it('checks the Lichess form limits', () => {
		const bad = (spec: Parameters<typeof arenaSpec>[0]) => errorsOf({ spec: arenaSpec(spec) });
		expect(bad({ name: 'x' })).toContain('invalid_name');
		expect(bad({ name: 'n'.repeat(31) })).toContain('invalid_name');
		expect(bad({ minutes: 65 })).toContain('invalid_duration');
		expect(bad({ clock: { limitSeconds: 300, incrementSeconds: 8 } })).toContain(
			'invalid_clock'
		);
		// 3 <= minutes*60 / (96*clockTime + 48*inc + 15) <= 150
		expect(bad({ minutes: 20, clock: { limitSeconds: 1800, incrementSeconds: 0 } })).toContain(
			'invalid_duration'
		);
		expect(bad({ clock: { limitSeconds: 15, incrementSeconds: 0 } })).toContain(
			'unratable_clock'
		);
		expect(bad({ clock: { limitSeconds: 0, incrementSeconds: 1 } })).toContain(
			'unratable_clock'
		);
		expect(
			bad({ berserkable: true, clock: { limitSeconds: 60, incrementSeconds: 5 } })
		).toContain('berserk_not_allowed');
		expect(bad({ minRating: 1050 })).toContain('invalid_condition');
		expect(bad({ maxRating: 1650 })).toContain('invalid_condition');
		expect(errorsOf({ spec: swissSpec({ rounds: 2 }) })).toContain('invalid_duration');
		expect(errorsOf({ spec: swissSpec({ roundIntervalSeconds: 7 }) })).toContain(
			'invalid_duration'
		);
	});

	it('refuses when the daily quota is spent, per visibility', () => {
		expect(errorsOf({ quota: { public: 12, private: 0 } })).toContain('quota_exhausted');
		expect(errorsOf({ quota: { public: 11, private: 0 } })).toEqual([]);
		const priv = arenaSpec({ password: 'secret' });
		expect(errorsOf({ spec: priv, quota: { public: 12, private: 23 } })).toEqual([]);
		expect(errorsOf({ spec: priv, quota: { public: 0, private: 24 } })).toContain(
			'quota_exhausted'
		);
	});

	it('derives eligibility conditions from the season config, snapped down to Lichess values', () => {
		const plan = planOf({
			season: season({
				config: { eligibility: { minAccountAgeMs: 20 * DAY, minRatedGames: 25 } }
			})
		});
		expect(plan.accountAgeDays).toBe(14);
		expect(plan.minRatedGames).toBe(20);
		expect(planOf({ spec: swissSpec() }).minRatedGames).toBe(20);
	});

	it('berserkable comes from the season config, default false', () => {
		expect(planOf().berserkable).toBe(false);
		expect(planOf({ season: season({ config: { berserkable: true } }) }).berserkable).toBe(
			true
		);
		expect(
			planOf({
				spec: arenaSpec({ berserkable: false }),
				season: season({ config: { berserkable: true } })
			}).berserkable
		).toBe(false);
	});

	describe('allow-list', () => {
		const prize = arenaSpec({ prizeDeciding: true });
		it('is generated (deduplicated, lower case, sorted) for prize-deciding events only', () => {
			expect(planOf().allowList).toBeNull();
			expect(planOf({ spec: prize, allowList: ['Bob', 'alice', 'bob'] }).allowList).toEqual([
				'alice',
				'bob'
			]);
		});
		it('refuses an empty list (it would let everyone in) and one over the limit', () => {
			expect(errorsOf({ spec: prize, allowList: [] })).toContain('allow_list_empty');
			expect(
				errorsOf({ spec: prize, allowList: ['a', 'b', 'c'], allowListMax: 2 })
			).toContain('allow_list_too_long');
			const many = Array.from({ length: 501 }, (_, i) => `u${i}`);
			expect(errorsOf({ spec: prize, allowList: many })).toContain('allow_list_too_long');
			expect(errorsOf({ spec: prize, allowList: many.slice(0, 500) })).toEqual([]);
		});
	});
});

describe('form encoding (field names of the OpenAPI spec)', () => {
	it('arena create/update form', () => {
		const plan = planOf({
			spec: arenaSpec({
				description: 'Season final',
				password: 'pw',
				minRating: 1200,
				maxRating: 1800,
				prizeDeciding: true
			}),
			allowList: ['bob', 'alice']
		});
		const form = buildArenaForm(plan, MARKER);
		expect(Object.fromEntries(form)).toEqual({
			name: 'Blitz Arena 1',
			clockTime: '5',
			clockIncrement: '0',
			minutes: '60',
			startDate: String(FIXTURE_NOW + 2 * DAY),
			rated: 'true',
			berserkable: 'false',
			streakable: 'false',
			hasChat: 'true',
			description: `Season final\n\n${MARKER}`,
			password: 'pw',
			'conditions.teamMember.teamId': 'arena-team',
			'conditions.accountAge': '14',
			'conditions.nbRatedGame.nb': '20',
			'conditions.minRating.rating': '1200',
			'conditions.maxRating.rating': '1800',
			'conditions.allowList': 'alice,bob'
		});
		expect([...form.keys()].slice(0, 3)).toEqual(['name', 'clockTime', 'clockIncrement']);
	});

	it('a public arena has no password, allow-list or rating field', () => {
		const form = buildArenaForm(planOf(), MARKER);
		expect(form.has('password')).toBe(false);
		expect(form.has('conditions.allowList')).toBe(false);
		expect(form.has('conditions.maxRating.rating')).toBe(false);
		expect(form.get('description')).toBe(MARKER);
		expect(form.get('streakable')).toBe('false');
	});

	it('fractional minutes keep the Lichess enum value', () => {
		const plan = planOf({
			spec: arenaSpec({ clock: { limitSeconds: 45, incrementSeconds: 0 }, minutes: 30 }),
			season: season({ perfs: ['bullet'] })
		});
		expect(buildArenaForm(plan, MARKER).get('clockTime')).toBe('0.75');
	});

	it('swiss create/edit form', () => {
		const plan = planOf({
			spec: swissSpec({ hasChat: false, maxRating: 2000 }),
			season: season({
				config: { eligibility: { minAccountAgeMs: 30 * DAY, minRatedGames: 33 } }
			})
		});
		expect(Object.fromEntries(buildSwissForm(plan, MARKER))).toEqual({
			name: 'Blitz Swiss 1',
			'clock.limit': '180',
			'clock.increment': '2',
			nbRounds: '7',
			startsAt: String(FIXTURE_NOW + 2 * DAY),
			roundInterval: '10',
			rated: 'true',
			chatFor: '0',
			description: MARKER,
			'conditions.teamMember.teamId': 'arena-team',
			'conditions.accountAge': '30',
			'conditions.nbRatedGame.nb': '33',
			'conditions.maxRating.rating': '2000'
		});
	});

	it('refuses to build the wrong kind', () => {
		expect(() => buildSwissForm(planOf(), MARKER)).toThrow();
		expect(() => buildArenaForm(planOf({ spec: swissSpec() }), MARKER)).toThrow();
	});
});
