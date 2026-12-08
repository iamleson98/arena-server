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
		account: { disabled: false },
		rulesAccepted: true,
		invite: null,
		now: NOW,
		...over
	};
}

describe('joinEligibility', () => {
	it('admits an account in good standing', () => {
		expect(joinEligibility(join())).toEqual({ eligible: true, initialStatus: 'active' });
	});

	it('reports every failing reason', () => {
		const d = joinEligibility(
			join({ seasonState: 'review', account: { disabled: true }, rulesAccepted: false })
		);
		expect(d).toEqual({
			eligible: false,
			reasons: ['season_closed', 'account_not_in_good_standing', 'rules_not_accepted']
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

function row(userId: number, pointsNum: number, over: Partial<StandingRow> = {}): StandingRow {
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
		const r = row(1, 50);
		expect(eligibility(r)).toEqual([]);
		const few = row(1, 50, { breakdown: r.breakdown.slice(0, 3) });
		expect(eligibility(few)).toEqual(['too_few_tournaments', 'no_final_month_tournament']);
		expect(eligibility(r, { excluded: true, flagged: true })).toEqual(['excluded', 'flagged']);
	});

	it('final month is an activity rule: a ranked entry that missed best-N or the weekly cap still counts', () => {
		const early = [1, 2, 3, 4].map((i) => entry(i, T0 + i * 7 * DAY_MS));
		for (const reason of ['weekly_cap', 'beyond_best_n'] as const) {
			const dropped = entry(5, inFinalMonth, { counted: false, reason });
			expect(eligibility(row(1, 50, { breakdown: [...early, dropped] }))).toEqual([]);
		}
		// A result that was never ranked (gated, excluded) is not activity.
		const unranked = entry(5, inFinalMonth, {
			counted: false,
			reason: 'not_portal',
			rank: null
		});
		expect(eligibility(row(1, 50, { breakdown: [...early, unranked] }))).toEqual([
			'no_final_month_tournament'
		]);
		// Just outside the window (30 days before the end) does not qualify; exactly on it does.
		const edge = (at: number) => row(1, 50, { breakdown: [...early, entry(5, at)] });
		expect(eligibility(edge(SEASON.endsAt - 30 * DAY_MS - 1))).toEqual([
			'no_final_month_tournament'
		]);
		expect(eligibility(edge(SEASON.endsAt - 30 * DAY_MS))).toEqual([]);
	});

	it('does not require the final month when the config drops it', () => {
		const config = { ...CONFIG, finalMonthRequirement: { required: false, windowMs: 0 } };
		const few = row(1, 50, {
			breakdown: row(1, 0)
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
		const p = podium(table([row(1, 90), row(2, 80), row(3, 70), row(4, 60)]), CONFIG, SEASON);
		expect(p.places.map((x) => [x.place, x.userId])).toEqual([
			[1, 1],
			[2, 2],
			[3, 3]
		]);
		expect(p.ties).toEqual([]);
		expect(p.needsPlayoff).toBe(false);
	});

	it('skips ineligible and excluded users', () => {
		const few = row(2, 80, { breakdown: [], countedCount: 0 });
		const p = podium(
			table(
				[row(1, 90), few, row(3, 70), row(4, 60), row(5, 50)],
				[{ userId: 301, reason: 'disabled' }]
			),
			CONFIG,
			SEASON
		);
		expect(p.places.map((x) => x.userId)).toEqual([1, 3, 4]);
		expect(p.ineligible).toEqual([
			{ userId: 301, reasons: ['flagged'] },
			{ userId: 2, reasons: ['too_few_tournaments', 'no_final_month_tournament'] }
		]);
	});

	it('does not guess when the boundary of the top three is tied', () => {
		const p = podium(table([row(1, 90), row(2, 80), row(3, 80), row(4, 60)]), CONFIG, SEASON);
		expect(p.places.map((x) => [x.place, x.userId])).toEqual([[1, 1]]);
		expect(p.ties).toEqual([{ sharedPlace: 2, slots: 2, userIds: [2, 3], pointsNum: 80 }]);
		expect(p.needsPlayoff).toBe(true);
		const q = podium(
			table([row(1, 90), row(2, 80), row(3, 70), row(4, 70), row(5, 70)]),
			CONFIG,
			SEASON
		);
		expect(q.places.map((x) => x.userId)).toEqual([1, 2]);
		expect(q.ties).toEqual([{ sharedPlace: 3, slots: 1, userIds: [3, 4, 5], pointsNum: 70 }]);
	});

	it('resolves a tie with the head-to-head mini-league over counted tournaments only', () => {
		const t = table([row(1, 80), row(2, 80), row(3, 70)]);
		const g = (
			white: number,
			black: number,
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
			games: [g(2, 1, 'white'), g(1, 2, 'white', 'tx')]
		});
		expect(p.places.map((x) => [x.place, x.userId, x.resolvedBy])).toEqual([
			[1, 2, 'head_to_head'],
			[2, 1, 'head_to_head'],
			[3, 3, 'points']
		]);
		expect(p.needsPlayoff).toBe(false);
		// Level on the mini-league: still tied.
		const level = podium(t, CONFIG, SEASON, { games: [g(2, 1, 'draw')] });
		expect(level.ties).toEqual([{ sharedPlace: 1, slots: 2, userIds: [1, 2], pointsNum: 80 }]);
	});

	it('uses an injected playoff result for what head-to-head left tied, and validates it', () => {
		const t = table([row(1, 80), row(2, 80), row(3, 70)]);
		const played = podium(t, CONFIG, SEASON, { playoff: () => [[2], [1]] });
		expect(played.places.map((x) => [x.place, x.userId, x.resolvedBy])).toEqual([
			[1, 2, 'playoff'],
			[2, 1, 'playoff'],
			[3, 3, 'points']
		]);
		expect(podium(t, CONFIG, SEASON, { playoff: () => null }).needsPlayoff).toBe(true);
		const garbage = podium(t, CONFIG, SEASON, { playoff: () => [[1], [399]] });
		expect(garbage.ties).toEqual([
			{ sharedPlace: 1, slots: 2, userIds: [1, 2], pointsNum: 80 }
		]);
		const partial = podium(table([row(1, 80), row(2, 80), row(3, 80)]), CONFIG, SEASON, {
			playoff: () => [[3], [1, 2]]
		});
		expect(partial.places.map((x) => [x.place, x.userId])).toEqual([[1, 3]]);
		expect(partial.ties).toEqual([
			{ sharedPlace: 2, slots: 2, userIds: [1, 2], pointsNum: 80 }
		]);
	});

	it('ignores a tie that starts below the podium', () => {
		const p = podium(
			table([row(1, 90), row(2, 80), row(3, 70), row(4, 60), row(5, 60)]),
			CONFIG,
			SEASON
		);
		expect(p.needsPlayoff).toBe(false);
	});
});

describe('headToHead', () => {
	const counted = new Set(['t1']);
	const g = (
		white: number,
		black: number,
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
			g(1, 2, 'white'),
			g(2, 3, 'draw'),
			g(3, 1, 'white'), // c beats a
			g(1, 326, 'white'), // z is not in the league
			g(1, 2, 'black', 'tx') // not a counted tournament
		];
		// a: 1 + 0 = 1; b: 0 + 0.5 = 0.5; c: 0.5 + 1 = 1.5.
		expect(headToHead(games, counted, [1, 2, 3])).toEqual([[3], [1], [2]]);
	});

	it('keeps level players in one tier and orders tiers best first', () => {
		expect(headToHead([g(1, 2, 'draw'), g(3, 1, 'white')], counted, [1, 2, 3])).toEqual([
			[3],
			[1, 2]
		]);
		expect(headToHead([], counted, [2, 1])).toEqual([[1, 2]]);
		expect(headToHead([g(1, 2, 'draw')], counted, [1, 2])).toEqual([[1, 2]]);
	});
});
