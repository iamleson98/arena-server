import { describe, expect, it } from 'vitest';
import {
	POLL_BASE_MS,
	POLL_MAX_MS,
	isLiveBody,
	movedKeys,
	pollDelay,
	rowsFromBody,
	type LiveBody
} from '../../src/lib/features/live.ts';

const body = (over: Partial<LiveBody> = {}): LiveBody => ({
	serverNow: 1,
	pointsDen: 10,
	season: { id: 's', status: 'live' },
	official: {
		computedAt: 1,
		rows: [
			{ rank: 1, name: 'A', pointsNum: 50, countedCount: 3 },
			{ rank: 2, name: 'B', pointsNum: 40, countedCount: 3 }
		]
	},
	live: null,
	sync: { available: true, state: 'running', stale: false },
	age: { official: 1, live: null, liveSource: null },
	...over
});

describe('live standings body', () => {
	it('accepts the endpoint shape and refuses anything else', () => {
		expect(isLiveBody(body())).toBe(true);
		expect(isLiveBody(null)).toBe(false);
		expect(isLiveBody({ serverNow: 'x' })).toBe(false);
		expect(isLiveBody({ ...body(), sync: null })).toBe(false);
	});

	it('shows the official rows when no projection exists', () => {
		const rows = rowsFromBody(body());
		expect(rows.map((r) => [r.name, r.rank, r.points, r.rankDelta])).toEqual([
			['A', 1, 5, null],
			['B', 2, 4, null]
		]);
		expect(rows.every((r) => r.officialRank === r.rank && !r.provisional)).toBe(true);
		expect(rowsFromBody(body({ official: null }))).toEqual([]);
	});

	it('prefers the projection and derives the rank change from the official rank', () => {
		const rows = rowsFromBody(
			body({
				live: {
					computedAt: 2,
					rows: [
						{
							rank: 1,
							name: 'B',
							officialRank: 2,
							pointsIfEndedNowNum: 55,
							provisionalDeltaNum: 15,
							countedCount: 4,
							provisional: true
						},
						{
							rank: 2,
							name: 'A',
							officialRank: 1,
							pointsIfEndedNowNum: 50,
							provisionalDeltaNum: 0,
							countedCount: 3,
							provisional: false
						}
					]
				}
			})
		);
		expect(rows.map((r) => [r.name, r.rankDelta, r.provisional])).toEqual([
			['B', 1, true],
			['A', -1, false]
		]);
		expect(rows[0]!.points).toBe(5.5);
	});

	it('flags the rows whose rank changed, never new or unchanged ones', () => {
		const before = [
			{ name: 'A', rank: 1 },
			{ name: 'B', rank: 2 }
		];
		const after = [
			{ name: 'B', rank: 1 },
			{ name: 'A', rank: 2 },
			{ name: 'C', rank: 3 }
		];
		expect([...movedKeys(before, after)].sort()).toEqual(['A', 'B']);
		expect(movedKeys(before, before).size).toBe(0);
	});
});

describe('poll back-off', () => {
	it('polls at the base interval and doubles with each failure up to the cap', () => {
		const middle = () => 0.5;
		expect(pollDelay(0, middle)).toBe(POLL_BASE_MS);
		expect(pollDelay(1, middle)).toBe(POLL_BASE_MS * 2);
		expect(pollDelay(2, middle)).toBe(POLL_BASE_MS * 4);
		expect(pollDelay(50, middle)).toBe(POLL_MAX_MS);
		// spread by ±20 %
		expect(pollDelay(0, () => 0)).toBe(Math.round(POLL_BASE_MS * 0.8));
		expect(pollDelay(0, () => 1)).toBe(Math.round(POLL_BASE_MS * 1.2));
		for (let i = 0; i < 50; i++) {
			const delay = pollDelay(0);
			expect(delay).toBeGreaterThanOrEqual(POLL_BASE_MS * 0.8);
			expect(delay).toBeLessThanOrEqual(POLL_BASE_MS * 1.2);
		}
		expect(POLL_BASE_MS).toBeGreaterThanOrEqual(10_000);
		expect(POLL_BASE_MS).toBeLessThanOrEqual(15_000);
	});
});
