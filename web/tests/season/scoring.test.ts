import { describe, expect, it } from 'vitest';
import {
	seasonStandings,
	tournamentPoints,
	validateConfig
} from '../../src/lib/server/season/scoring.ts';
import type { ScoringInput } from '../../src/lib/server/season/scoring.ts';
import type { StandingRow } from '../../src/lib/server/season/types.ts';
import { DAY_MS, HOUR_MS } from '../../src/lib/server/season/types.ts';
import { CONFIG, DEN, SEASON, T0, fillerPlayers, player, pts, race, tour } from './fixtures.ts';

// Hand-computed: every expected numerator is table[rank] * min(field, 30) * weight-in-thousandths,
// over a denominator of 30 * 1000.

const CAP = SEASON.endsAt + 3 * HOUR_MS;

function input(over: Partial<ScoringInput>): ScoringInput {
	return {
		config: CONFIG,
		season: SEASON,
		tournaments: [],
		results: [],
		participants: fillerPlayers(),
		exclusions: [],
		...over
	};
}

function standings(over: Partial<ScoringInput>) {
	const res = seasonStandings(input(over));
	if (!res.ok) throw new Error(res.errors.map((e) => e.message).join(', '));
	return res.value;
}

const row = (rows: readonly StandingRow[], userId: string): StandingRow => {
	const found = rows.find((r) => r.userId === userId);
	if (!found) throw new Error(`no row ${userId}`);
	return found;
};

const score = (over: Partial<ScoringInput> & { tournament: ReturnType<typeof tour> }) => {
	const res = tournamentPoints({ ...input({}), ...over });
	if (!res.ok) throw new Error(res.errors.map((e) => e.message).join(', '));
	return res.value;
};

describe('tournamentPoints', () => {
	it('scales by field / K below K and not above (exact numerators)', () => {
		const half = score({ tournament: tour('t1'), results: race('t1', [], 15) });
		expect(half.field).toBe(15);
		expect(half.entries[0]?.pointsNum).toBe(25 * 15 * 1000); // 375000 / 30000 = 12.5
		expect(half.entries[1]?.pointsNum).toBe(18 * 15 * 1000); // 9
		const full = score({ tournament: tour('t1'), results: race('t1', [], 45) });
		expect(full.entries[0]?.pointsNum).toBe(750_000); // 25
	});

	it('pays participation points beyond the table', () => {
		const s = score({ tournament: tour('t1'), results: race('t1', [], 30) });
		expect(s.entries[9]?.pointsNum).toBe(1 * 30 * 1000); // rank 10: table value 1
		expect(s.entries[10]?.pointsNum).toBe(30_000); // rank 11: participation point
	});

	it('scores nothing below the minimum field and starts at the minimum', () => {
		const small = score({ tournament: tour('t1'), results: race('t1', [], 7) });
		expect(small.gate).toBe('below_min_field');
		expect(small.entries.every((e) => e.pointsNum === 0 && e.rank === null)).toBe(true);
		const ok = score({ tournament: tour('t1'), results: race('t1', [], 8) });
		expect(ok.gate).toBeNull();
		expect(ok.entries[0]?.pointsNum).toBe(25 * 8 * 1000);
	});

	it('weighs swiss with the multiplier', () => {
		const s = score({ tournament: tour('t1', { kind: 'swiss' }), results: race('t1', [], 30) });
		expect(s.entries[0]?.pointsNum).toBe(25 * 30 * 1500); // 37.5
		expect(s.entries[1]?.pointsNum).toBe(18 * 30 * 1500); // 27
	});

	it('counts only portal-created finished final tournaments that start inside the season', () => {
		const cases = [
			[tour('t1', { createdByPortal: false }), 'not_portal'],
			[tour('t1', { status: 'started', finishedAt: null }), 'not_finished'],
			[tour('t1', { status: 'cancelled', finishedAt: null }), 'not_finished'],
			[tour('t1', { finalized: false }), 'not_finalized'],
			[tour('t1', { startsAt: SEASON.startsAt - 1 }), 'before_season_start'],
			[tour('t1', { startsAt: SEASON.endsAt }), 'after_season_end']
		] as const;
		for (const [tournament, gate] of cases) {
			expect(score({ tournament, results: race('t1', [], 30) }).gate).toBe(gate);
		}
	});

	it('closing cap: finishing exactly at ends_at + cap counts, one ms later scores 0', () => {
		const start = SEASON.endsAt - 1;
		const atCap = tour('t1', { startsAt: start, finishedAt: CAP });
		expect(score({ tournament: atCap, results: race('t1', [], 30) }).gate).toBeNull();
		const late = tour('t1', { startsAt: start, finishedAt: CAP + 1 });
		const s = score({ tournament: late, results: race('t1', [], 30) });
		expect(s.gate).toBe('past_closing_cap');
		expect(s.entries.every((e) => e.pointsNum === 0 && e.rank === null)).toBe(true);
		// A tighter configured cap moves the line.
		const tight = score({
			config: { ...CONFIG, closingCapMs: HOUR_MS },
			tournament: atCap,
			results: race('t1', [], 30)
		});
		expect(tight.gate).toBe('past_closing_cap');
	});

	it('honours the perf scope', () => {
		const config = { ...CONFIG, perfScope: ['rapid'] };
		const s = score({ config, tournament: tour('t1'), results: race('t1', [], 30) });
		expect(s.gate).toBe('out_of_scope');
	});

	it('closes ranks up when a user is disqualified, flagged or excluded, keeping the field', () => {
		const participants = [
			...fillerPlayers().filter((p) => !['f01', 'f02', 'f03'].includes(p.userId)),
			player('f01', { status: 'dq' }),
			player('f02', { tosViolation: true }),
			player('f03')
		];
		const s = score({
			tournament: tour('t1'),
			results: race('t1', [], 30),
			participants,
			exclusions: [{ userId: 'f03', reason: 'owner' }]
		});
		expect(s.entries.slice(0, 3).map((e) => [e.userId, e.rank, e.reason])).toEqual([
			['f01', null, 'excluded'],
			['f02', null, 'excluded'],
			['f03', null, 'excluded']
		]);
		expect(s.entries[3]).toMatchObject({ userId: 'f04', rank: 1, pointsNum: 750_000 });
		expect(s.entries[4]).toMatchObject({ userId: 'f05', rank: 2, pointsNum: 540_000 });
		expect(s.field).toBe(30);
	});

	it('field counts everyone ever accepted who played; pending never counts', () => {
		// 8 players, the first one removed later: still a field of 8, so everyone is paid.
		const removed = fillerPlayers().map((p) =>
			p.userId === 'f01' ? { ...p, status: 'removed' as const } : p
		);
		const s = score({
			tournament: tour('t1'),
			results: race('t1', [], 8),
			participants: removed
		});
		expect(s.field).toBe(8);
		expect(s.gate).toBeNull();
		expect(s.entries[0]).toMatchObject({ userId: 'f01', rank: null, reason: 'not_active' });
		expect(s.entries[1]).toMatchObject({ userId: 'f02', rank: 1, pointsNum: 25 * 8 * 1000 });
		const pending = fillerPlayers().map((p) =>
			p.userId === 'f01' ? { ...p, status: 'pending' as const } : p
		);
		const p = score({
			tournament: tour('t1'),
			results: race('t1', [], 8),
			participants: pending
		});
		expect(p.field).toBe(7);
		expect(p.gate).toBe('below_min_field');
	});

	it('a field override frozen at the final sync wins over the computed field', () => {
		const big = score({
			tournament: tour('t1', { fieldOverride: 30 }),
			results: race('t1', [], 8)
		});
		expect(big.field).toBe(30);
		expect(big.entries[0]?.pointsNum).toBe(750_000);
		const small = score({
			tournament: tour('t1', { fieldOverride: 5 }),
			results: race('t1', [], 30)
		});
		expect(small.gate).toBe('below_min_field');
	});

	it('does not rank users without a game or who are not active participants', () => {
		const results = race('t1', [], 12).map((r) =>
			r.userId === 'f01' ? { ...r, played: false } : r
		);
		const participants = fillerPlayers().map((p) =>
			p.userId === 'f02' ? { ...p, status: 'removed' as const } : p
		);
		const s = score({ tournament: tour('t1'), results, participants });
		expect(s.entries[0]).toMatchObject({ userId: 'f01', reason: 'not_played' });
		expect(s.entries[1]).toMatchObject({ userId: 'f02', reason: 'not_active' });
		expect(s.entries[2]).toMatchObject({ userId: 'f03', rank: 1 });
		expect(s.field).toBe(11); // f01 never played; f02 (removed) did
	});

	it('bracket: peak is taken up to the tournament start; over the cap voids and closes ranks up', () => {
		const at = (days: number, rating: number) => ({
			perf: 'blitz',
			at: T0 + days * DAY_MS,
			rating
		});
		const participants = [
			...fillerPlayers(),
			// Rises above the cap only after the tournament: keeps the result.
			player('a', { ratingHistory: [at(0, 1500), at(20, 2000)] }),
			// 1850 before the tournament: void.
			player('b', { ratingHistory: [at(0, 1500), at(5, 1850)] }),
			// 1800 equals the cap: allowed.
			player('e', { ratingHistory: [at(10, 1800)] })
		];
		const s = score({
			tournament: tour('t1', { bracketCap: 1800, startsAt: T0 + 10 * DAY_MS }),
			results: race('t1', ['b', 'a', 'e'], 30),
			participants
		});
		expect(s.entries[0]).toMatchObject({ userId: 'b', reason: 'bracket_void', rank: null });
		expect(s.entries[1]).toMatchObject({ userId: 'a', rank: 1, pointsNum: 750_000 });
		expect(s.entries[2]).toMatchObject({ userId: 'e', rank: 2, pointsNum: 540_000 });
	});

	it('bracket: unknown history keeps the rank slot, pays 0 and nobody moves up', () => {
		const at = (days: number, rating: number) => ({
			perf: 'blitz',
			at: T0 + days * DAY_MS,
			rating
		});
		const participants = [
			...fillerPlayers(),
			player('a', { ratingHistory: [at(0, 1500)] }),
			player('c', { ratingHistory: [] }),
			// Only a rating from before the season: outside the window, so unknown.
			player('d', { ratingHistory: [at(-1, 2000)] })
		];
		const s = score({
			tournament: tour('t1', { bracketCap: 1800, startsAt: T0 + 10 * DAY_MS }),
			results: race('t1', ['c', 'd', 'a'], 30),
			participants
		});
		expect(s.entries[0]).toMatchObject({
			userId: 'c',
			rank: 1,
			pointsNum: 0,
			reason: 'bracket_pending'
		});
		expect(s.entries[1]).toMatchObject({ userId: 'd', rank: 2, reason: 'bracket_pending' });
		expect(s.entries[2]).toMatchObject({ userId: 'a', rank: 3, pointsNum: 15 * 30 * 1000 });
		expect(s.bracketPending).toBe(2);
	});

	it('returns typed errors instead of throwing', () => {
		const dup = tournamentPoints({
			...input({}),
			tournament: tour('t1'),
			results: [...race('t1', [], 8), ...race('t1', [], 8)]
		});
		expect(dup.ok).toBe(false);
		const badConfig = tournamentPoints({
			...input({ config: { ...CONFIG, fieldScaleK: 0 } }),
			tournament: tour('t1'),
			results: []
		});
		expect(badConfig).toMatchObject({ ok: false, errors: [{ code: 'invalid_config' }] });
		const bad = seasonStandings(
			input({
				tournaments: [tour('t1'), tour('t1')],
				results: [
					{
						tournamentId: 'zz',
						userId: 'f01',
						lichessRank: 0,
						played: true,
						rating: null
					}
				]
			})
		);
		expect(bad.ok).toBe(false);
		if (!bad.ok) {
			expect(bad.errors.map((e) => e.code)).toEqual(
				expect.arrayContaining(['duplicate_tournament', 'unknown_tournament'])
			);
		}
		const season = seasonStandings(input({ season: { startsAt: 5, endsAt: 5 } }));
		expect(season).toMatchObject({ ok: false, errors: [{ code: 'invalid_season' }] });
	});

	it('rejects duplicate Lichess ranks in a finalized tournament and non-finite numbers', () => {
		const clash = race('t1', [], 10).map((r) =>
			r.lichessRank === 3 ? { ...r, lichessRank: 2 } : r
		);
		expect(seasonStandings(input({ tournaments: [tour('t1')], results: clash }))).toMatchObject(
			{
				ok: false,
				errors: [{ code: 'duplicate_rank' }]
			}
		);
		// Not final yet: the clash is tolerated (it is not scored anyway).
		expect(
			seasonStandings(
				input({ tournaments: [tour('t1', { finalized: false })], results: clash })
			).ok
		).toBe(true);
		const nan = [
			input({ tournaments: [tour('t1', { startsAt: Number.NaN })] }),
			input({ tournaments: [tour('t1', { finishedAt: Number.POSITIVE_INFINITY })] }),
			input({ tournaments: [tour('t1', { status: 'finished', finishedAt: null })] }),
			input({ tournaments: [tour('t1', { bracketCap: Number.NaN })] }),
			input({
				participants: [
					player('a', { ratingHistory: [{ perf: 'blitz', at: 1, rating: Number.NaN }] })
				]
			}),
			input({ participants: [player('a', { joinedAt: Number.NaN })] }),
			input({
				tournaments: [tour('t1')],
				results: [
					{
						tournamentId: 't1',
						userId: 'f01',
						lichessRank: 1,
						played: true,
						rating: Number.NaN
					}
				]
			})
		];
		for (const bad of nan) expect(seasonStandings(bad).ok).toBe(false);
	});

	it('validates the config', () => {
		const bad = (over: Partial<typeof CONFIG>) =>
			validateConfig({ ...CONFIG, ...over }).length > 0;
		expect(validateConfig(CONFIG)).toEqual([]);
		expect(bad({ swissMultiplier: 0.9 })).toBe(true);
		expect(bad({ swissMultiplier: 1.2, arenaWeight: 1.3 })).toBe(true);
		expect(bad({ arenaWeight: 0 })).toBe(true);
		expect(bad({ swissMultiplier: 1.2345 })).toBe(true);
		expect(bad({ pointsTable: [10, 12] })).toBe(true);
		expect(bad({ pointsTable: [10.5] })).toBe(true);
		expect(bad({ fieldScaleK: 0 })).toBe(true);
		expect(bad({ minField: 0 })).toBe(true);
		expect(bad({ bestN: 0 })).toBe(true);
		expect(bad({ weekOffsetMs: Number.NaN })).toBe(true);
		expect(bad({ swissMultiplier: Number.NaN })).toBe(true);
	});
});

describe('seasonStandings', () => {
	const week = (n: number) => T0 + n * 7 * DAY_MS + DAY_MS;

	it('applies the weekly cap, keeping the best three of a week', () => {
		const placements: [string, string[]][] = [
			['t1', ['f01', 'f02', 'f03', 'a']],
			['t2', ['a']],
			['t3', ['f01', 'a']],
			['t4', ['f01', 'f02', 'a']]
		];
		const tournaments = placements.map(([id], i) =>
			tour(id, { startsAt: week(0) + i * HOUR_MS })
		);
		const results = placements.flatMap(([id, first]) => race(id, first));
		const s = standings({
			tournaments,
			results,
			participants: [...fillerPlayers(), player('a')]
		});
		const a = row(s.rows, 'a');
		expect(a.pointsNum).toBe((25 + 18 + 15) * 30_000);
		const capped = a.breakdown.filter((b) => b.reason === 'weekly_cap');
		expect(capped.map((b) => [b.tournamentId, b.pointsNum])).toEqual([['t1', 12 * 30_000]]);
		expect(a.breakdown.filter((b) => b.counted)).toHaveLength(3);
	});

	it('breaks equal values by lower tournament id, not by start time', () => {
		const config = { ...CONFIG, weeklyCap: 1 };
		// Same week, same value (rank 1 of 30): 'a' starts later than 'b' but has the lower id.
		const tournaments = [
			tour('b', { startsAt: week(0) }),
			tour('a', { startsAt: week(0) + HOUR_MS })
		];
		const s = standings({
			config,
			tournaments,
			results: [...race('a', ['x']), ...race('b', ['x'])],
			participants: [...fillerPlayers(), player('x')]
		});
		const x = row(s.rows, 'x');
		expect(x.breakdown.find((b) => b.tournamentId === 'a')?.counted).toBe(true);
		expect(x.breakdown.find((b) => b.tournamentId === 'b')?.reason).toBe('weekly_cap');
	});

	it('takes the best N across weeks and says why the rest did not count', () => {
		const config = { ...CONFIG, bestN: 2 };
		const tournaments = [0, 1, 2].map((i) => tour(`t${i}`, { startsAt: week(i) }));
		const results = [
			...race('t0', ['f01', 'a']),
			...race('t1', ['f01', 'f02', 'f03', 'a']),
			...race('t2', ['a'])
		];
		const s = standings({
			config,
			tournaments,
			results,
			participants: [...fillerPlayers(), player('a')]
		});
		const a = row(s.rows, 'a');
		expect(a.pointsNum).toBe((25 + 18) * 30_000);
		expect(a.countedCount).toBe(2);
		expect(a.breakdown.find((b) => b.tournamentId === 't1')).toMatchObject({
			counted: false,
			reason: 'beyond_best_n',
			pointsNum: 12 * 30_000
		});
		expect(a.firstPlaces).toBe(1);
		expect(a.podiums).toBe(2);
		expect(a.averageRank).toBe(1.5);
	});

	it('weeks start Monday 00:00 ICT (UTC+7): Sunday 23:00 ICT and Monday 01:00 ICT differ', () => {
		const sunday = T0 + 7 * DAY_MS - 8 * HOUR_MS; // Sunday 16:00 UTC = 23:00 ICT
		const monday = T0 + 7 * DAY_MS - 6 * HOUR_MS; // Sunday 18:00 UTC = Monday 01:00 ICT
		const base = {
			tournaments: [tour('t1', { startsAt: sunday }), tour('t2', { startsAt: monday })],
			results: [...race('t1', ['a']), ...race('t2', ['a'])],
			participants: [...fillerPlayers(), player('a')]
		};
		const ict = standings({ ...base, config: { ...CONFIG, weeklyCap: 1 } });
		expect(row(ict.rows, 'a').pointsNum).toBe(2 * 25 * 30_000);
		const utc = standings({ ...base, config: { ...CONFIG, weeklyCap: 1, weekOffsetMs: 0 } });
		expect(row(utc.rows, 'a').pointsNum).toBe(25 * 30_000);
	});

	it('moves everyone up when a user is disqualified and removes them from the standings', () => {
		const base = {
			tournaments: [tour('t1')],
			results: race('t1', ['a', 'b', 'c']),
			participants: [...fillerPlayers(), player('a'), player('b'), player('c')]
		};
		const before = standings(base);
		expect(row(before.rows, 'b').pointsNum).toBe(18 * 30_000);
		const after = standings({ ...base, exclusions: [{ userId: 'a', reason: 'cheating' }] });
		expect(row(after.rows, 'b').pointsNum).toBe(25 * 30_000);
		expect(row(after.rows, 'c').pointsNum).toBe(18 * 30_000);
		expect(after.rows.some((r) => r.userId === 'a')).toBe(false);
		expect(after.excluded).toEqual([{ userId: 'a', reason: 'cheating' }]);
	});

	it('breaks ties by first places, podiums, average rank, then lower user id, never join time', () => {
		// x: one win (25). y: ranks 3 and 5 (15 + 10 = 25).
		const tournaments = [tour('t1', { startsAt: week(0) }), tour('t2', { startsAt: week(1) })];
		const results = [
			...race('t1', ['x', 'f01', 'y']),
			...race('t2', ['f01', 'f02', 'f03', 'f04', 'y'])
		];
		const participants = [
			...fillerPlayers(),
			player('x', { joinedAt: T0 + 9 }),
			player('y', { joinedAt: T0 })
		];
		const s = standings({ tournaments, results, participants });
		expect(row(s.rows, 'x').pointsNum).toBe(row(s.rows, 'y').pointsNum);
		expect(row(s.rows, 'x').rank).toBeLessThan(row(s.rows, 'y').rank);

		// u1 and u2 swap first and second: identical points, wins, podiums, average rank.
		const swap = standings({
			tournaments,
			results: [...race('t1', ['u2', 'u1']), ...race('t2', ['u1', 'u2'])],
			participants: [
				...fillerPlayers(),
				player('u1', { joinedAt: T0 + 5 }),
				player('u2', { joinedAt: T0 })
			]
		});
		expect(row(swap.rows, 'u1').pointsNum).toBe(row(swap.rows, 'u2').pointsNum);
		expect(row(swap.rows, 'u1').rank).toBe(1);
		expect(row(swap.rows, 'u2').rank).toBe(2);
	});

	it('exact arithmetic: three participation results at field 10 tie one at field 30', () => {
		// Participation point 1 at field 10 is 1/3; micro-rounding would make 3 x 0.333333 < 1.
		const config = { ...CONFIG, pointsTable: [] };
		const tournaments = [0, 1, 2, 3].map((i) => tour(`t${i}`, { startsAt: week(i) }));
		const results = [
			...race('t0', ['A'], 10),
			...race('t1', ['A'], 10),
			...race('t2', ['A'], 10),
			...race('t3', ['B'], 30)
		];
		const s = standings({
			config,
			tournaments,
			results,
			participants: [...fillerPlayers(), player('A'), player('B')]
		});
		expect(row(s.rows, 'A').pointsNum).toBe(3 * (1 * 10 * 1000)); // 30000
		expect(row(s.rows, 'B').pointsNum).toBe(1 * 30 * 1000); // 30000
		expect(pts(row(s.rows, 'A').pointsNum)).toBe(1);
		// A truly tied on points; A leads only through the chain (3 first places vs 1).
		expect(row(s.rows, 'A').rank).toBeLessThan(row(s.rows, 'B').rank);
		expect(s.pointsDen).toBe(DEN);
	});

	it('shows why a result did not count and lists every result of a gated tournament', () => {
		const s = standings({
			tournaments: [tour('t1', { createdByPortal: false })],
			results: race('t1', ['a']),
			participants: [...fillerPlayers(), player('a')]
		});
		const a = row(s.rows, 'a');
		expect(a.pointsNum).toBe(0);
		expect(a.breakdown).toEqual([
			expect.objectContaining({
				tournamentId: 't1',
				counted: false,
				reason: 'not_portal',
				rank: null
			})
		]);
		expect(s.tournaments[0]).toMatchObject({ gate: 'not_portal', field: 30 });
	});

	it('a finished tournament without final results scores nothing officially', () => {
		const s = standings({
			tournaments: [tour('t1', { finalized: false })],
			results: race('t1', ['a']),
			participants: [...fillerPlayers(), player('a')]
		});
		expect(row(s.rows, 'a').pointsNum).toBe(0);
		expect(row(s.rows, 'a').breakdown[0]?.reason).toBe('not_finalized');
	});

	it('ignores results of users who never joined through the portal', () => {
		const s = standings({
			tournaments: [tour('t1')],
			results: race('t1', ['ghost', 'a'], 31),
			participants: [...fillerPlayers(), player('a')]
		});
		// Field 30 (ghost is not a participant); a is the first active player.
		expect(row(s.rows, 'a').pointsNum).toBe(750_000);
		expect(s.rows.some((r) => r.userId === 'ghost')).toBe(false);
	});

	it('scores 60 tournaments x 300 players well within a generous time bound', () => {
		const participants = Array.from({ length: 300 }, (_, i) =>
			player(`p${String(i).padStart(3, '0')}`)
		);
		const tournaments = Array.from({ length: 60 }, (_, i) =>
			tour(`t${String(i).padStart(2, '0')}`, { startsAt: T0 + i * DAY_MS })
		);
		const results = tournaments.flatMap((t, ti) =>
			participants.map((p, i) => ({
				tournamentId: t.id,
				userId: p.userId,
				lichessRank: ((i * 7 + ti * 13) % 300) + 1,
				played: true,
				rating: 1500
			}))
		);
		const started = performance.now();
		const res = seasonStandings(input({ tournaments, results, participants }));
		const ms = performance.now() - started;
		expect(res.ok).toBe(true);
		expect(ms).toBeLessThan(500);
	});
});
