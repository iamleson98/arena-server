import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
	actionUrl,
	adminHref,
	formatClock,
	formatIct,
	ictLocalToUtcMs,
	isIctLocal,
	spanOf,
	stepUpRemaining,
	utcMsToIctLocal
} from '../../src/lib/features/admin/format.ts';
import { formatBytes } from '../../src/lib/features/admin/settings/model.ts';

describe('ICT wall clock <-> UTC ms', () => {
	it('reads a picker value as Indochina Time (UTC+7)', () => {
		expect(ictLocalToUtcMs('2026-11-18T14:30')).toBe(Date.UTC(2026, 10, 18, 7, 30));
		expect(ictLocalToUtcMs('2026-01-01T00:00')).toBe(Date.UTC(2025, 11, 31, 17, 0));
	});

	it('refuses what is not a real date and time', () => {
		for (const bad of [
			'',
			'2026-02-30T10:00',
			'2026-13-01T10:00',
			'2026-11-18T24:00',
			'2026-11-18',
			'x'
		])
			expect(ictLocalToUtcMs(bad), bad).toBeNull();
		expect(isIctLocal('2026-11-18T14:30')).toBe(true);
		expect(isIctLocal('')).toBe(false);
	});

	it('round-trips every minute', () => {
		fc.assert(
			fc.property(fc.integer({ min: 946_684_800_000, max: 4_102_444_800_000 }), (ms) => {
				const minute = Math.floor(ms / 60_000) * 60_000;
				expect(ictLocalToUtcMs(utcMsToIctLocal(minute))).toBe(minute);
			})
		);
	});

	it('has no value for nothing', () => {
		expect(utcMsToIctLocal(null)).toBe('');
		expect(utcMsToIctLocal(undefined)).toBe('');
	});

	it('shows ICT whatever the device zone is', () => {
		const at = Date.UTC(2026, 10, 18, 7, 30);
		expect(formatIct(at, 'en')).toContain('14:30');
		expect(formatIct(at, 'vi')).toContain('14:30');
	});
});

describe('spans and the step-up clock', () => {
	it('picks one unit', () => {
		expect(spanOf(45_000)).toEqual({ value: 45, unit: 's' });
		expect(spanOf(12 * 60_000)).toEqual({ value: 12, unit: 'm' });
		expect(spanOf(3 * 3_600_000)).toEqual({ value: 3, unit: 'h' });
		expect(spanOf(5 * 86_400_000)).toEqual({ value: 5, unit: 'd' });
		expect(spanOf(-5)).toEqual({ value: 0, unit: 's' });
	});

	it('formats m:ss and never goes negative', () => {
		expect(formatClock(5 * 60_000)).toBe('5:00');
		expect(formatClock(61_000)).toBe('1:01');
		expect(formatClock(59_001)).toBe('1:00');
		expect(formatClock(-3)).toBe('0:00');
	});

	it('counts what is left of a step-up, 0 when there is none', () => {
		expect(stepUpRemaining(null, 1000)).toBe(0);
		expect(stepUpRemaining(500, 1000)).toBe(0);
		expect(stepUpRemaining(61_000, 1000)).toBe(60_000);
	});
});

describe('admin addresses', () => {
	it('keep the language in the query, Vietnamese by default', () => {
		expect(adminHref('/admin/sync', 'vi')).toBe('/admin/sync');
		expect(adminHref('/admin/sync', 'en')).toBe('/admin/sync?lang=en');
		expect(adminHref('/admin/audit?page=2', 'en')).toBe('/admin/audit?page=2&lang=en');
		expect(actionUrl('save', 'vi')).toBe('?/save');
		expect(actionUrl('save', 'en')).toBe('?/save&lang=en');
	});
});

describe('formatBytes', () => {
	it('scales to a readable unit', () => {
		expect(formatBytes(0, 'en')).toBe('0 B');
		expect(formatBytes(1536, 'en')).toBe('1.5 KB');
		expect(formatBytes(5 * 1024 * 1024, 'en')).toBe('5 MB');
		expect(formatBytes(1536, 'vi')).toBe('1,5 KB');
	});
});
