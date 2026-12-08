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
import type { RankedPlayer } from '../../src/lib/server/portal/types.ts';

const body = (over: Partial<LiveBody> = {}): LiveBody => ({
	serverNow: 1,
	pointsDen: 10,
	season: { id: 's', status: 'live' },
	official: {
		computedAt: 1,
		rows: [
			{ rank: 1, userId: 'a', username: 'A', title: null, pointsNum: 50, countedCount: 3 },
			{ rank: 2, userId: 'b', username: 'B', title: 'FM', pointsNum: 40, countedCount: 3 }
		]
	},
	live: null,
	sync: { available: true, state: 'running', stale: false },
	age: { official: 1, live: null, syncLag: null },
	...over
});

const prev: RankedPlayer[] = [
	{
		userId: 'b',
		username: 'B',
		title: null,
		rank: 2,
		officialRank: 2,
		pointsNum: 40,
		points: 4,
		countedCount: 3,
		band: '1600-1999',
		provisional: false,
		rankDelta: null
	}
];

describe('live standings body', () => {
	it('accepts the endpoint shape and refuses anything else', () => {
		expect(isLiveBody(body())).toBe(true);
		expect(isLiveBody(null)).toBe(false);
		expect(isLiveBody({ serverNow: 'x' })).toBe(false);
		expect(isLiveBody({ ...body(), sync: null })).toBe(false);
	});

	it('shows the official rows when no projection exists', () => {
		const rows = rowsFromBody(body(), prev);
		expect(rows.map((r) => [r.userId, r.rank, r.points, r.rankDelta])).toEqual([
			['a', 1, 5, null],
			['b', 2, 4, null]
		]);
		// the band comes from the page that was rendered, the API does not send it
		expect(rows[1]!.band).toBe('1600-1999');
	});

	it('prefers the projection and derives the rank change from the official rank', () => {
		const rows = rowsFromBody(
			body({
				live: {
					computedAt: 2,
					rows: [
						{
							rank: 1,
							userId: 'b',
							username: 'B',
							title: null,
							officialRank: 2,
							pointsIfEndedNowNum: 55,
							provisionalDeltaNum: 15,
							countedCount: 4,
							provisional: true
						},
						{
							rank: 2,
							userId: 'a',
							username: 'A',
							title: null,
							officialRank: 1,
							pointsIfEndedNowNum: 50,
							provisionalDeltaNum: 0,
							countedCount: 3,
							provisional: false
						}
					]
				}
			}),
			prev
		);
		expect(rows.map((r) => [r.userId, r.rankDelta, r.provisional])).toEqual([
			['b', 1, true],
			['a', -1, false]
		]);
		expect(rows[0]!.points).toBe(5.5);
	});

	it('flags the rows whose rank changed, never new or unchanged ones', () => {
		const before = [
			{ userId: 'a', rank: 1 },
			{ userId: 'b', rank: 2 }
		];
		const after = [
			{ userId: 'b', rank: 1 },
			{ userId: 'a', rank: 2 },
			{ userId: 'c', rank: 3 }
		];
		expect([...movedKeys(before, after)].sort()).toEqual(['a', 'b']);
		expect(movedKeys(before, before).size).toBe(0);
	});
});

describe('poll back-off', () => {
	it('polls at the base interval and doubles with each failure up to the cap', () => {
		expect(pollDelay(0)).toBe(POLL_BASE_MS);
		expect(pollDelay(1)).toBe(POLL_BASE_MS * 2);
		expect(pollDelay(2)).toBe(POLL_BASE_MS * 4);
		expect(pollDelay(50)).toBe(POLL_MAX_MS);
		expect(POLL_BASE_MS).toBeGreaterThanOrEqual(10_000);
		expect(POLL_BASE_MS).toBeLessThanOrEqual(15_000);
	});
});
