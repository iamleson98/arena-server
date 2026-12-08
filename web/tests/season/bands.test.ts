import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
	DEFAULT_BANDS,
	assignBand,
	bandStandings,
	mostImproved,
	validateBands
} from '../../src/lib/server/season/bands.ts';
import { DEFAULT_SEASON_CONFIG } from '../../src/lib/server/season/config.ts';
import { validateConfig } from '../../src/lib/server/season/scoring.ts';
import type { RatingBand, Standings } from '../../src/lib/server/season/types.ts';
import { RUNS, keysArb, permute, run, worldArb } from './worlds.ts';

const KEYS = DEFAULT_BANDS.map((b) => b.key);
const bandIndex = (key: string | null) => KEYS.indexOf(key ?? '');

describe('assignBand', () => {
	it('puts the documented boundaries in the right band', () => {
		const at = (rating: number) => assignBand(rating);
		expect(at(0)).toBe('U1200');
		expect(at(1199)).toBe('U1200');
		expect(at(1200)).toBe('1200-1599');
		expect(at(1599.9)).toBe('1200-1599');
		expect(at(1600)).toBe('1600-1999');
		expect(at(1999)).toBe('1600-1999');
		expect(at(2000)).toBe('2000+');
		expect(at(3200)).toBe('2000+');
		expect(at(-50)).toBe('U1200');
		expect(at(Number.NaN)).toBeNull();
	});

	it('is total and monotone for any rating', () => {
		fc.assert(
			fc.property(
				fc.double({ min: -500, max: 4000, noNaN: true }),
				fc.double({ min: -500, max: 4000, noNaN: true }),
				(a, b) => {
					const [low, high] = a <= b ? [a, b] : [b, a];
					expect(bandIndex(assignBand(low))).toBeGreaterThanOrEqual(0);
					expect(bandIndex(assignBand(low))).toBeLessThanOrEqual(
						bandIndex(assignBand(high))
					);
				}
			),
			RUNS
		);
	});

	it('works with custom bands', () => {
		const bands: RatingBand[] = [
			{ key: 'low', min: 0, max: 999 },
			{ key: 'high', min: 1000, max: null }
		];
		expect(assignBand(999, bands)).toBe('low');
		expect(assignBand(1000, bands)).toBe('high');
	});
});

describe('band configuration', () => {
	it('the defaults are valid and part of the default season config', () => {
		expect(validateBands(DEFAULT_BANDS)).toEqual([]);
		expect(DEFAULT_SEASON_CONFIG.bands).toBe(DEFAULT_BANDS);
		expect(validateConfig(DEFAULT_SEASON_CONFIG)).toEqual([]);
	});

	it('a config without bands stays valid (backward compatible)', () => {
		const { bands: _bands, ...legacy } = DEFAULT_SEASON_CONFIG;
		expect(validateConfig(legacy)).toEqual([]);
	});

	it.each<[string, RatingBand[]]>([
		['empty', []],
		[
			'gap',
			[
				{ key: 'a', min: 0, max: 10 },
				{ key: 'b', min: 12, max: null }
			]
		],
		[
			'overlap',
			[
				{ key: 'a', min: 0, max: 10 },
				{ key: 'b', min: 10, max: null }
			]
		],
		['no open top', [{ key: 'a', min: 0, max: 10 }]],
		['not from zero', [{ key: 'a', min: 5, max: null }]],
		[
			'duplicate key',
			[
				{ key: 'a', min: 0, max: 10 },
				{ key: 'a', min: 11, max: null }
			]
		],
		['bad key', [{ key: 'a b', min: 0, max: null }]],
		[
			'max below min',
			[
				{ key: 'a', min: 0, max: -1 },
				{ key: 'b', min: 0, max: null }
			]
		]
	])('rejects %s', (_name, bands) => {
		expect(validateBands(bands).length).toBeGreaterThan(0);
		expect(validateConfig({ ...DEFAULT_SEASON_CONFIG, bands }).length).toBeGreaterThan(0);
	});
});

const standingsOf = (ids: string[], excluded: string[] = []): Standings => ({
	pointsDen: 30_000,
	rows: ids.map((userId, i) => ({
		rank: i + 1,
		userId,
		pointsNum: (ids.length - i) * 1000,
		countedCount: 5,
		firstPlaces: 0,
		podiums: 0,
		averageRank: 3,
		breakdown: []
	})),
	excluded: excluded.map((userId) => ({ userId, reason: 'owner' })),
	tournaments: []
});

describe('bandStandings', () => {
	it('re-ranks one band inside the official order and leaves the overall standings alone', () => {
		const standings = standingsOf(['a', 'b', 'c', 'd', 'e']);
		const before = structuredClone(standings);
		const participants = [
			{ userId: 'a', band: '2000+' },
			{ userId: 'b', band: 'U1200' },
			{ userId: 'c', band: '2000+' },
			{ userId: 'd', band: null },
			{ userId: 'e', band: '2000+' }
		];
		const rows = bandStandings(standings, participants, '2000+');
		expect(rows.map((r) => [r.userId, r.rank, r.pointsNum])).toEqual([
			['a', 1, 5000],
			['c', 2, 3000],
			['e', 3, 1000]
		]);
		expect(standings).toEqual(before);
		expect(bandStandings(standings, participants, 'U1200').map((r) => r.userId)).toEqual(['b']);
		expect(bandStandings(standings, participants, '1600-1999')).toEqual([]);
	});

	it('properties over real scored worlds', () => {
		fc.assert(
			fc.property(
				worldArb,
				fc.array(fc.constantFrom(...KEYS, null), { minLength: 12, maxLength: 12 }),
				keysArb,
				keysArb,
				(world, bandPick, k1, k2) => {
					const standings = run(world);
					const before = structuredClone(standings);
					const participants = world.participants.map((p, i) => ({
						userId: p.userId,
						band: bandPick[i % bandPick.length] ?? null
					}));
					const excluded = new Set(standings.excluded.map((e) => e.userId));
					const byUser = new Map(standings.rows.map((r) => [r.userId, r]));
					for (const key of KEYS) {
						const rows = bandStandings(standings, participants, key);
						const shuffled = bandStandings(
							{ ...standings, rows: permute(standings.rows, k1) },
							permute(participants, k2),
							key
						);
						expect(shuffled).toEqual(rows);
						rows.forEach((row, i) => {
							expect(row.rank).toBe(i + 1);
							const official = byUser.get(row.userId)!;
							expect(row.pointsNum).toBe(official.pointsNum);
							expect(row.breakdown).toBe(official.breakdown);
							expect(excluded.has(row.userId)).toBe(false);
							expect(participants.find((p) => p.userId === row.userId)?.band).toBe(
								key
							);
							if (i > 0) {
								// the official order is kept: a lower official rank never overtakes
								expect(official.rank).toBeGreaterThan(
									byUser.get(rows[i - 1]!.userId)!.rank
								);
							}
						});
					}
					expect(standings).toEqual(before);
				}
			),
			RUNS
		);
	});
});

describe('mostImproved', () => {
	const standings = standingsOf(['a', 'b', 'c', 'd', 'e', 'f'], ['g']);
	const participants = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'].map((userId) => ({
		userId,
		status: 'active' as const,
		ratingAtJoin: 1500 as number | null
	}));
	const config = { minCountedTournaments: 4 };

	it('ranks the gain since joining, ties by user id, and honours every exclusion', () => {
		const ratings = new Map([
			['a', 1600],
			['b', 1700],
			['c', 1600],
			['d', 1500], // no gain
			['e', 1900], // below min counted (see below)
			['f', 1550],
			['g', 2100], // excluded
			['h', 1800] // not in the standings: 0 counted tournaments
		]);
		const thin: Standings = {
			...standings,
			rows: standings.rows.map((r) => (r.userId === 'e' ? { ...r, countedCount: 3 } : r))
		};
		const list = mostImproved({
			participants: participants.map((p) =>
				p.userId === 'f' ? { ...p, status: 'dq' as const } : p
			),
			currentRatings: ratings,
			standings: thin,
			config
		});
		// f is disqualified in the participants given, e has too few tournaments, g is excluded
		expect(list.map((e) => [e.userId, e.gain, e.rank])).toEqual([
			['b', 200, 1],
			['a', 100, 2],
			['c', 100, 3]
		]);
	});

	it('skips unknown ratings, is deterministic under shuffling', () => {
		fc.assert(
			fc.property(
				fc.array(fc.integer({ min: 1300, max: 1800 }), { minLength: 8, maxLength: 8 }),
				keysArb,
				(current, keys) => {
					const ratings = new Map(participants.map((p, i) => [p.userId, current[i]!]));
					const base = mostImproved({
						participants,
						currentRatings: ratings,
						standings,
						config
					});
					const shuffled = mostImproved({
						participants: permute(participants, keys),
						currentRatings: ratings,
						standings,
						config
					});
					expect(shuffled).toEqual(base);
					expect(
						base.every((e) => e.gain > 0 && e.userId !== 'g' && e.userId !== 'h')
					).toBe(true);
					expect(base.map((e) => e.gain)).toEqual(
						[...base.map((e) => e.gain)].sort((a, b) => b - a)
					);
				}
			),
			RUNS
		);
		const unknown = mostImproved({
			participants: [{ userId: 'a', status: 'active', ratingAtJoin: null }],
			currentRatings: new Map([['a', 1900]]),
			standings,
			config
		});
		expect(unknown).toEqual([]);
	});
});
