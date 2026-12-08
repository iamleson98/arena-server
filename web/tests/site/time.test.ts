import { describe, expect, it } from 'vitest';
import {
	anchorFromReply,
	coarseAge,
	compactUnits,
	serverNowAt,
	splitDuration,
	tileText,
	untilNextTick
} from '../../src/lib/features/time.ts';

describe('countdown clock', () => {
	it('ticks from the server anchor with the monotonic clock, ignoring the device clock', () => {
		const anchor = { server: 1_000_000, perf: 5_000 };
		expect(serverNowAt(anchor, 5_000)).toBe(1_000_000);
		expect(serverNowAt(anchor, 8_500)).toBe(1_003_500);
		// a monotonic clock never runs backwards; a reading before the anchor does not rewind
		expect(serverNowAt(anchor, 4_000)).toBe(1_000_000);
	});

	it('anchors a reply at the middle of its round trip', () => {
		expect(anchorFromReply(10_000, 100, 300)).toEqual({ server: 10_000, perf: 200 });
	});

	it('splits a duration into days, hours, minutes and seconds', () => {
		expect(splitDuration(2 * 86_400_000 + 3 * 3_600_000 + 4 * 60_000 + 5_999)).toEqual({
			days: 2,
			hours: 3,
			minutes: 4,
			seconds: 5
		});
		expect(splitDuration(-5)).toEqual({ days: 0, hours: 0, minutes: 0, seconds: 0 });
	});

	it('formats tiles with two digits and lets days grow', () => {
		expect(tileText({ days: 3, hours: 4, minutes: 5, seconds: 6 })).toEqual([
			'03',
			'04',
			'05',
			'06'
		]);
		expect(tileText({ days: 123, hours: 0, minutes: 0, seconds: 0 })[0]).toBe('123');
	});

	it('waits for the next whole second', () => {
		expect(untilNextTick(10_000, 7_250)).toBe(750);
		expect(untilNextTick(10_000, 10_000)).toBe(1000);
		expect(untilNextTick(10_000, 11_000)).toBe(1000);
	});
});

describe('ages and compact durations', () => {
	it('picks the largest unit', () => {
		expect(coarseAge(30_000)).toEqual({ unit: 'seconds', count: 30 });
		expect(coarseAge(4 * 60_000 + 5)).toEqual({ unit: 'minutes', count: 4 });
		expect(coarseAge(3 * 3_600_000)).toEqual({ unit: 'hours', count: 3 });
		expect(coarseAge(2 * 86_400_000)).toEqual({ unit: 'days', count: 2 });
	});

	it('keeps the two largest non-zero units, at least a minute', () => {
		expect(compactUnits(2 * 86_400_000 + 3 * 3_600_000 + 9 * 60_000)).toEqual([
			{ unit: 'days', n: 2 },
			{ unit: 'hours', n: 3 }
		]);
		expect(compactUnits(3 * 3_600_000 + 12 * 60_000)).toEqual([
			{ unit: 'hours', n: 3 },
			{ unit: 'minutes', n: 12 }
		]);
		expect(compactUnits(10_000)).toEqual([{ unit: 'minutes', n: 1 }]);
	});
});
