import { describe, expect, it } from 'vitest';
import { QUOTA_PUBLIC_PER_DAY } from '../../src/lib/server/organizer/config.ts';
import { DAY_MS, DEFAULT_SEASON_CONFIG, weekIndex } from '../../src/lib/server/season/index.ts';
import {
	DEFAULT_TEMPLATES,
	planSeasonSchedule,
	type ScheduleSeason,
	type ScheduleTemplates
} from '../../src/lib/server/seasons/index.ts';

// Mon 2026-01-05 00:00 ICT .. Mon 2026-02-02 00:00 ICT (ICT = UTC+7, no DST).
const STARTS = Date.UTC(2026, 0, 4, 17);
const ENDS = STARTS + 28 * DAY_MS;
const BEFORE = STARTS - 3 * DAY_MS;

const season = (over: Partial<ScheduleSeason> = {}): ScheduleSeason => ({
	status: 'scheduled',
	startsAt: STARTS,
	endsAt: ENDS,
	config: DEFAULT_SEASON_CONFIG,
	existingStartsAt: [],
	createdToday: 0,
	...over
});
const iso = (ms: number) => new Date(ms).toISOString();
const summary = (plans: { spec: { name: string; startsAt: number } }[]) =>
	plans.map((p) => `${p.spec.name} ${iso(p.spec.startsAt)}`);

describe('planSeasonSchedule', () => {
	it('golden: Wed and Sat 20:30 ICT arenas, the final swiss on the last Saturday', () => {
		const { plans, skipped } = planSeasonSchedule(season(), DEFAULT_TEMPLATES, BEFORE);
		expect(summary(plans)).toEqual([
			'Blitz Arena 07/01 2026-01-07T13:30:00.000Z',
			'Blitz Arena 10/01 2026-01-10T13:30:00.000Z',
			'Blitz Arena 14/01 2026-01-14T13:30:00.000Z',
			'Blitz Arena 17/01 2026-01-17T13:30:00.000Z',
			'Blitz Arena 21/01 2026-01-21T13:30:00.000Z',
			'Blitz Arena 24/01 2026-01-24T13:30:00.000Z',
			'Blitz Arena 28/01 2026-01-28T13:30:00.000Z',
			'Season Final 2026-01-31T13:30:00.000Z'
		]);
		expect(skipped).toEqual([]);
		const [arena] = plans;
		expect(arena?.spec).toMatchObject({
			kind: 'arena',
			minutes: 90,
			clock: { limitSeconds: 300, incrementSeconds: 0 },
			rated: true,
			berserkable: false,
			prizeDeciding: false
		});
		expect(plans.at(-1)?.spec).toMatchObject({
			kind: 'swiss',
			rounds: 9,
			clock: { limitSeconds: 300, incrementSeconds: 0 },
			rated: true,
			prizeDeciding: true
		});
	});

	it('uses the same UTC time all year (Vietnam has no DST)', () => {
		const summer = Date.UTC(2026, 5, 7, 17);
		const { plans } = planSeasonSchedule(
			season({ startsAt: summer, endsAt: summer + 28 * DAY_MS }),
			DEFAULT_TEMPLATES,
			summer - DAY_MS
		);
		expect(new Set(plans.map((p) => iso(p.spec.startsAt).slice(10)))).toEqual(
			new Set(['T13:30:00.000Z'])
		);
	});

	it('respects the weekly cap, keeping the swiss slot', () => {
		const { plans, skipped } = planSeasonSchedule(
			season({ config: { ...DEFAULT_SEASON_CONFIG, weeklyCap: 1 } }),
			DEFAULT_TEMPLATES,
			BEFORE
		);
		expect(summary(plans)).toEqual([
			'Blitz Arena 07/01 2026-01-07T13:30:00.000Z',
			'Blitz Arena 14/01 2026-01-14T13:30:00.000Z',
			'Blitz Arena 21/01 2026-01-21T13:30:00.000Z',
			'Season Final 2026-01-31T13:30:00.000Z'
		]);
		expect(skipped.filter((s) => s.reason === 'weekly_cap_reached')).toHaveLength(4);
		const weeks = plans.map((p) =>
			weekIndex(p.spec.startsAt, DEFAULT_SEASON_CONFIG.weekOffsetMs)
		);
		expect(new Set(weeks).size).toBe(plans.length);
	});

	it('never lets a tournament end after the season plus its closing cap', () => {
		// The season ends Saturday 21:00 ICT: the swiss (about 75 min) cannot fit on that day.
		const ends = Date.UTC(2026, 0, 31, 14);
		const { plans } = planSeasonSchedule(season({ endsAt: ends }), DEFAULT_TEMPLATES, BEFORE);
		const swiss = plans.find((p) => p.spec.kind === 'swiss');
		expect(iso(swiss!.spec.startsAt)).toBe('2026-01-24T13:30:00.000Z');
		// one tournament on the swiss day: its arena is dropped
		expect(plans.filter((p) => p.spec.startsAt === swiss!.spec.startsAt)).toHaveLength(1);
		for (const p of plans) {
			const end =
				p.spec.kind === 'arena'
					? p.spec.startsAt + p.spec.minutes * 60_000
					: p.spec.startsAt + 2 * 3_600_000;
			expect(end).toBeLessThanOrEqual(ends + DEFAULT_SEASON_CONFIG.closingCapMs);
		}
	});

	it('plans only the future, and again after some exist adds nothing twice', () => {
		const first = planSeasonSchedule(season(), DEFAULT_TEMPLATES, BEFORE);
		const later = planSeasonSchedule(season(), DEFAULT_TEMPLATES, Date.UTC(2026, 0, 12));
		expect(later.plans.every((p) => p.spec.startsAt > Date.UTC(2026, 0, 12))).toBe(true);
		const existing = first.plans.slice(0, 3).map((p) => p.spec.startsAt);
		const again = planSeasonSchedule(
			season({ existingStartsAt: existing }),
			DEFAULT_TEMPLATES,
			BEFORE
		);
		expect(again.plans.map((p) => p.spec.startsAt)).toEqual(
			first.plans.slice(3).map((p) => p.spec.startsAt)
		);
		expect(again.skipped.map((s) => s.reason)).toEqual([
			'already_scheduled',
			'already_scheduled',
			'already_scheduled'
		]);
		const deterministic = planSeasonSchedule(season(), DEFAULT_TEMPLATES, BEFORE);
		expect(deterministic).toEqual(first);
	});

	it('an existing swiss is not planned again, nor an arena on its day', () => {
		const swissStart = Date.UTC(2026, 0, 31, 13, 30);
		const { plans, skipped } = planSeasonSchedule(
			season({ existingStartsAt: [swissStart] }),
			DEFAULT_TEMPLATES,
			BEFORE
		);
		expect(plans.map((p) => p.spec.startsAt)).not.toContain(swissStart);
		expect(skipped).toEqual([
			{ name: 'Season Final', startsAt: swissStart, reason: 'already_scheduled' }
		]);
		expect(plans.at(-1)?.spec.startsAt).toBe(Date.UTC(2026, 0, 28, 13, 30));
	});

	it('refuses everything in a season that is not scheduled or live', () => {
		const { plans, skipped } = planSeasonSchedule(
			season({ status: 'review' }),
			DEFAULT_TEMPLATES,
			BEFORE
		);
		expect(plans).toEqual([]);
		expect(new Set(skipped.map((s) => s.reason))).toEqual(new Set(['season_closed']));
	});

	it('a pinned swiss start is used when it fits, and reported when it does not', () => {
		const pinned = Date.UTC(2026, 0, 17, 13, 30);
		const ok = planSeasonSchedule(
			season(),
			{ ...DEFAULT_TEMPLATES, swiss: { ...DEFAULT_TEMPLATES.swiss!, startsAt: pinned } },
			BEFORE
		);
		expect(ok.plans.find((p) => p.spec.kind === 'swiss')?.spec.startsAt).toBe(pinned);
		const bad = planSeasonSchedule(
			season(),
			{
				...DEFAULT_TEMPLATES,
				swiss: { ...DEFAULT_TEMPLATES.swiss!, startsAt: ENDS - 60_000 }
			},
			BEFORE
		);
		expect(bad.skipped).toContainEqual({
			name: 'Season Final',
			startsAt: null,
			reason: 'no_slot'
		});
	});

	it('spreads creation over Lichess days of at most the daily quota', () => {
		const daily: ScheduleTemplates = {
			arena: { ...DEFAULT_TEMPLATES.arena!, weekdays: [0, 1, 2, 3, 4, 5, 6] },
			swiss: null
		};
		const { plans } = planSeasonSchedule(
			season({ config: { ...DEFAULT_SEASON_CONFIG, weeklyCap: 7 }, createdToday: 4 }),
			daily,
			Date.UTC(2026, 0, 5, 3)
		);
		const perDay = new Map<string, number>();
		for (const p of plans) perDay.set(p.createOnDay, (perDay.get(p.createOnDay) ?? 0) + 1);
		expect([...perDay.entries()]).toEqual([
			['2026-01-05', QUOTA_PUBLIC_PER_DAY - 4],
			['2026-01-06', QUOTA_PUBLIC_PER_DAY],
			['2026-01-07', 28 - 8 - QUOTA_PUBLIC_PER_DAY]
		]);
		for (const p of plans) {
			expect(Date.parse(`${p.createOnDay}T00:00:00Z`)).toBeLessThan(p.spec.startsAt);
		}
	});

	it('drops a plan that would only be creatable after it starts', () => {
		const now = Date.UTC(2026, 0, 7, 5); // Wed 12:00 ICT, the 20:30 arena is 8.5 h away
		const { plans, skipped } = planSeasonSchedule(
			season({ createdToday: QUOTA_PUBLIC_PER_DAY }),
			{ ...DEFAULT_TEMPLATES, swiss: null },
			now
		);
		expect(skipped).toContainEqual({
			name: 'Blitz Arena 07/01',
			startsAt: Date.UTC(2026, 0, 7, 13, 30),
			reason: 'quota_exhausted'
		});
		expect(plans[0]?.createOnDay).toBe('2026-01-08');
	});
});
