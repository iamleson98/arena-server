import { describe, expect, it } from 'vitest';
import {
	joinEligibility,
	podium,
	podiumEligibility,
	type JoinRequest
} from '../../src/lib/server/season/eligibility.ts';
import { headToHead } from '../../src/lib/server/season/headtohead.ts';
import type { BreakdownEntry, StandingRow, Standings } from '../../src/lib/server/season/types.ts';
import { DAY_MS } from '../../src/lib/server/season/types.ts';
import { CONFIG, SEASON, T0 } from './fixtures.ts';

const NOW = T0 + 30 * DAY_MS;

function join(over: Partial<JoinRequest> = {}): JoinRequest {
	return {
		config: CONFIG,
		seasonState: 'live',
		account: {
			createdAtLichess: NOW - 15 * DAY_MS,
			ratedGames: 20,
			disabled: false,
			tosViolation: false
		},
		rulesAccepted: true,
		invite: null,
		now: NOW,
		...over
	};
}

describe('joinEligibility', () => {
	it('admits an account at exactly the thresholds', () => {
		expect(joinEligibility(join())).toEqual({ eligible: true, initialStatus: 'active' });
	});

	it('reports every failing reason and never guesses unknown data', () => {
		const d = joinEligibility(
			join({
				seasonState: 'review',
				account: {
					createdAtLichess: null,
					ratedGames: null,
					disabled: true,
					tosViolation: false
				},
				rulesAccepted: false
			})
		);
		expect(d).toEqual({
			eligible: false,
			reasons: [
				'season_closed',
				'account_not_in_good_standing',
				'account_age_unknown',
				'rated_games_unknown',
				'rules_not_accepted'
			]
		});
		const young = joinEligibility(
			join({
				account: {
					createdAtLichess: NOW - 14 * DAY_MS + 1,
					ratedGames: 19,
					disabled: false,
					tosViolation: false
				}
			})
		);
		expect(young).toEqual({
			eligible: false,
			reasons: ['account_too_young', 'too_few_rated_games']
		});
	});

	it('maps registration modes: approval is pending, invite_only needs a valid invite', () => {
		const approval = { ...CONFIG, registration: 'approval' as const };
		expect(joinEligibility(join({ config: approval }))).toEqual({
			eligible: true,
			initialStatus: 'pending'
		});
		const invite = { ...CONFIG, registration: 'invite_only' as const };
		expect(joinEligibility(join({ config: invite }))).toEqual({
			eligible: false,
			reasons: ['invite_required']
		});
		const good = { revoked: false, expiresAt: NOW + 1, maxUses: 2, uses: 1 };
		expect(joinEligibility(join({ config: invite, invite: good }))).toEqual({
			eligible: true,
			initialStatus: 'pending'
		});
		const bad = { revoked: true, expiresAt: NOW, maxUses: 1, uses: 1 };
		expect(joinEligibility(join({ config: invite, invite: bad }))).toEqual({
			eligible: false,
			reasons: ['invite_revoked', 'invite_expired', 'invite_exhausted']
		});
	});
});

const inFinalMonth = SEASON.endsAt - 5 * DAY_MS;

function entry(i: number, startsAt: number, over: Partial<BreakdownEntry> = {}): BreakdownEntry {
	return {
		tournamentId: `t${i}`,
		kind: 'arena',
		startsAt,
		counted: true,
		pointsNum: 10,
		rank: 2,
		field: 30,
		scale: 1,
		weight: 1,
		...over
	};
}

function row(userId: string, pointsNum: number, over: Partial<StandingRow> = {}): StandingRow {
	const breakdown = over.breakdown ?? [
		entry(1, T0 + DAY_MS),
		entry(2, T0 + 8 * DAY_MS),
		entry(3, T0 + 15 * DAY_MS),
		entry(4, inFinalMonth)
	];
	return {
		rank: 0,
		userId,
		pointsNum,
		countedCount: breakdown.filter((b) => b.counted).length,
		firstPlaces: 0,
		podiums: 0,
		averageRank: 2,
		breakdown,
		...over
	};
}

function table(rows: StandingRow[], excluded: Standings['excluded'] = []): Standings {
	return {
		pointsDen: 30_000,
		rows: rows.map((r, i) => ({ ...r, rank: i + 1 })),
		excluded,
		tournaments: [
			{ tournamentId: 't1', gate: null, field: 30, scale: 1, weight: 1, bracketPending: 0 },
			{
				tournamentId: 'tx',
				gate: 'not_portal',
				field: 30,
				scale: 1,
				weight: 1,
				bracketPending: 0
			}
		]
	};
}

const eligibility = (r: StandingRow, over = {}) =>
	podiumEligibility({
		row: r,
		config: CONFIG,
		season: SEASON,
		excluded: false,
		flagged: false,
		...over
	});

describe('podiumEligibility', () => {
	it('needs enough counted tournaments and final-month activity', () => {
		const r = row('a', 50);
		expect(eligibility(r)).toEqual([]);
		const few = row('a', 50, { breakdown: r.breakdown.slice(0, 3) });
		expect(eligibility(few)).toEqual(['too_few_tournaments', 'no_final_month_tournament']);
		expect(eligibility(r, { excluded: true, flagged: true })).toEqual(['excluded', 'flagged']);
	});

	it('final month is an activity rule: a ranked entry that missed best-N or the weekly cap still counts', () => {
		const early = [1, 2, 3, 4].map((i) => entry(i, T0 + i * 7 * DAY_MS));
		for (const reason of ['weekly_cap', 'beyond_best_n'] as const) {
			const dropped = entry(5, inFinalMonth, { counted: false, reason });
			expect(eligibility(row('a', 50, { breakdown: [...early, dropped] }))).toEqual([]);
		}
		// A result that was never ranked (gated, excluded) is not activity.
		const unranked = entry(5, inFinalMonth, {
			counted: false,
			reason: 'not_portal',
			rank: null
		});
		expect(eligibility(row('a', 50, { breakdown: [...early, unranked] }))).toEqual([
			'no_final_month_tournament'
		]);
		// Just outside the window (30 days before the end) does not qualify; exactly on it does.
		const edge = (at: number) => row('a', 50, { breakdown: [...early, entry(5, at)] });
		expect(eligibility(edge(SEASON.endsAt - 30 * DAY_MS - 1))).toEqual([
			'no_final_month_tournament'
		]);
		expect(eligibility(edge(SEASON.endsAt - 30 * DAY_MS))).toEqual([]);
	});

	it('does not require the final month when the config drops it', () => {
		const config = { ...CONFIG, finalMonthRequirement: { required: false, windowMs: 0 } };
		const few = row('a', 50, {
			breakdown: row('a', 0)
				.breakdown.slice(0, 4)
				.map((b) => ({ ...b, startsAt: T0 }))
		});
		expect(
			podiumEligibility({ row: few, config, season: SEASON, excluded: false, flagged: false })
		).toEqual([]);
	});
});

describe('podium', () => {
	it('returns the top three with no tie', () => {
		const p = podium(
			table([row('a', 90), row('b', 80), row('c', 70), row('d', 60)]),
			CONFIG,
			SEASON
		);
		expect(p.places.map((x) => [x.place, x.userId])).toEqual([
			[1, 'a'],
			[2, 'b'],
			[3, 'c']
		]);
		expect(p.ties).toEqual([]);
		expect(p.needsPlayoff).toBe(false);
	});

	it('skips ineligible and excluded users', () => {
		const few = row('b', 80, { breakdown: [], countedCount: 0 });
		const p = podium(
			table(
				[row('a', 90), few, row('c', 70), row('d', 60), row('e', 50)],
				[{ userId: 'x', reason: 'tos_violation' }]
			),
			CONFIG,
			SEASON
		);
		expect(p.places.map((x) => x.userId)).toEqual(['a', 'c', 'd']);
		expect(p.ineligible).toEqual([
			{ userId: 'x', reasons: ['flagged'] },
			{ userId: 'b', reasons: ['too_few_tournaments', 'no_final_month_tournament'] }
		]);
	});

	it('does not guess when the boundary of the top three is tied', () => {
		const p = podium(
			table([row('a', 90), row('b', 80), row('c', 80), row('d', 60)]),
			CONFIG,
			SEASON
		);
		expect(p.places.map((x) => [x.place, x.userId])).toEqual([[1, 'a']]);
		expect(p.ties).toEqual([{ sharedPlace: 2, slots: 2, userIds: ['b', 'c'], pointsNum: 80 }]);
		expect(p.needsPlayoff).toBe(true);
		const q = podium(
			table([row('a', 90), row('b', 80), row('c', 70), row('d', 70), row('e', 70)]),
			CONFIG,
			SEASON
		);
		expect(q.places.map((x) => x.userId)).toEqual(['a', 'b']);
		expect(q.ties).toEqual([
			{ sharedPlace: 3, slots: 1, userIds: ['c', 'd', 'e'], pointsNum: 70 }
		]);
	});

	it('resolves a tie with the head-to-head mini-league over counted tournaments only', () => {
		const t = table([row('a', 80), row('b', 80), row('c', 70)]);
		const g = (
			white: string,
			black: string,
			result: 'white' | 'black' | 'draw',
			tournamentId = 't1'
		) => ({
			tournamentId,
			whiteId: white,
			blackId: black,
			result
		});
		// b beats a in a counted tournament; a's win is in a tournament that does not count.
		const p = podium(t, CONFIG, SEASON, {
			games: [g('b', 'a', 'white'), g('a', 'b', 'white', 'tx')]
		});
		expect(p.places.map((x) => [x.place, x.userId, x.resolvedBy])).toEqual([
			[1, 'b', 'head_to_head'],
			[2, 'a', 'head_to_head'],
			[3, 'c', 'points']
		]);
		expect(p.needsPlayoff).toBe(false);
		// Level on the mini-league: still tied.
		const level = podium(t, CONFIG, SEASON, { games: [g('b', 'a', 'draw')] });
		expect(level.ties).toEqual([
			{ sharedPlace: 1, slots: 2, userIds: ['a', 'b'], pointsNum: 80 }
		]);
	});

	it('uses an injected playoff result for what head-to-head left tied, and validates it', () => {
		const t = table([row('a', 80), row('b', 80), row('c', 70)]);
		const played = podium(t, CONFIG, SEASON, { playoff: () => [['b'], ['a']] });
		expect(played.places.map((x) => [x.place, x.userId, x.resolvedBy])).toEqual([
			[1, 'b', 'playoff'],
			[2, 'a', 'playoff'],
			[3, 'c', 'points']
		]);
		expect(podium(t, CONFIG, SEASON, { playoff: () => null }).needsPlayoff).toBe(true);
		const garbage = podium(t, CONFIG, SEASON, { playoff: () => [['a'], ['zzz']] });
		expect(garbage.ties).toEqual([
			{ sharedPlace: 1, slots: 2, userIds: ['a', 'b'], pointsNum: 80 }
		]);
		const partial = podium(table([row('a', 80), row('b', 80), row('c', 80)]), CONFIG, SEASON, {
			playoff: () => [['c'], ['a', 'b']]
		});
		expect(partial.places.map((x) => [x.place, x.userId])).toEqual([[1, 'c']]);
		expect(partial.ties).toEqual([
			{ sharedPlace: 2, slots: 2, userIds: ['a', 'b'], pointsNum: 80 }
		]);
	});

	it('ignores a tie that starts below the podium', () => {
		const p = podium(
			table([row('a', 90), row('b', 80), row('c', 70), row('d', 60), row('e', 60)]),
			CONFIG,
			SEASON
		);
		expect(p.needsPlayoff).toBe(false);
	});
});

describe('headToHead', () => {
	const counted = new Set(['t1']);
	const g = (
		white: string,
		black: string,
		result: 'white' | 'black' | 'draw',
		tournamentId = 't1'
	) => ({
		tournamentId,
		whiteId: white,
		blackId: black,
		result
	});

	it('scores a mini-league 1 / 0.5 / 0 among the tied players only', () => {
		const games = [
			g('a', 'b', 'white'),
			g('b', 'c', 'draw'),
			g('c', 'a', 'white'), // c beats a
			g('a', 'z', 'white'), // z is not in the league
			g('a', 'b', 'black', 'tx') // not a counted tournament
		];
		// a: 1 + 0 = 1; b: 0 + 0.5 = 0.5; c: 0.5 + 1 = 1.5.
		expect(headToHead(games, counted, ['a', 'b', 'c'])).toEqual([['c'], ['a'], ['b']]);
	});

	it('keeps level players in one tier and orders tiers best first', () => {
		expect(
			headToHead([g('a', 'b', 'draw'), g('c', 'a', 'white')], counted, ['a', 'b', 'c'])
		).toEqual([['c'], ['a', 'b']]);
		expect(headToHead([], counted, ['b', 'a'])).toEqual([['a', 'b']]);
		expect(headToHead([g('a', 'b', 'draw')], counted, ['a', 'b'])).toEqual([['a', 'b']]);
	});
});
