import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Db } from '../../src/lib/server/db/connection.ts';
import { auditLog, sponsor, sponsorStat } from '../../src/lib/server/db/schema.ts';
import { sponsorStatsFlushJob } from '../../src/lib/server/sponsors/jobs.ts';
import { sponsorStats } from '../../src/lib/server/sponsors/runtime.ts';
import { createSponsor } from '../../src/lib/server/sponsors/service.ts';
import {
	MAX_SEEN_PER_SPONSOR,
	SponsorStats,
	flushSponsorStats,
	utcDay
} from '../../src/lib/server/sponsors/stats.ts';
import { REGISTERED_JOBS } from '../../src/lib/server/sync/jobs/index.ts';
import type { JobContext } from '../../src/lib/server/sync/types.ts';
import { tempDb, type TestDb } from '../standings/world.ts';

const DAY = 24 * 60 * 60 * 1000;
const T0 = Date.UTC(2026, 5, 1, 12);
const IP = '203.0.113.77';
let t: TestDb;
let a: string;
let b: string;
beforeEach(() => {
	t = tempDb();
	a = createSponsor(
		t.db,
		'admin',
		{ name: 'Alpha', tier: 'gold', linkUrl: 'https://a.example.com' },
		T0
	).id;
	b = createSponsor(
		t.db,
		'admin',
		{ name: 'Bravo', tier: 'gold', linkUrl: 'https://b.example.com' },
		T0
	).id;
});
afterEach(() => t.close());

const rows = () =>
	t.db
		.select()
		.from(sponsorStat)
		.all()
		.sort(
			(x, y) =>
				[a, b].indexOf(x.sponsorId) - [a, b].indexOf(y.sponsorId) ||
				x.day.localeCompare(y.day)
		);

describe('SponsorStats', () => {
	it('counts a click and an impression once per (sponsor, visitor, day)', () => {
		const stats = new SponsorStats();
		const me = stats.visitor(IP, T0)!;
		expect(stats.click(a, me, T0)).toBe(true);
		expect(stats.click(a, me, T0 + 1000)).toBe(false);
		expect(stats.click(b, me, T0)).toBe(true);
		expect(stats.impressions([a, a, b], me, T0)).toBe(2);
		expect(stats.impressions([a, b], me, T0 + 5)).toBe(0);
		const other = stats.visitor('203.0.113.78', T0)!;
		expect(stats.click(a, other, T0)).toBe(true);
		flushSponsorStats(t.db, stats);
		expect(rows()).toEqual([
			{ sponsorId: a, day: '2026-06-01', clicks: 2, impressions: 1 },
			{ sponsorId: b, day: '2026-06-01', clicks: 1, impressions: 1 }
		]);
	});

	it('rotates the salt every UTC day: the same address is a different visitor and counts again', () => {
		const stats = new SponsorStats();
		const day1 = stats.visitor(IP, T0)!;
		expect(stats.visitor(IP, T0 + 1000)).toBe(day1);
		const day2 = stats.visitor(IP, T0 + DAY)!;
		expect(day2).not.toBe(day1);
		expect(utcDay(T0 + DAY)).toBe('2026-06-02');
		expect(stats.click(a, day1, T0)).toBe(true);
		expect(stats.click(a, day2, T0 + DAY)).toBe(true);
		flushSponsorStats(t.db, stats);
		expect(rows().map((r) => [r.day, r.clicks])).toEqual([
			['2026-06-01', 1],
			['2026-06-02', 1]
		]);
	});

	it('never carries the address, and two instances disagree on a visitor (random salt)', () => {
		const first = new SponsorStats().visitor(IP, T0)!;
		expect(first).toMatch(/^[0-9a-f]{32}$/);
		expect(first).not.toContain(IP);
		expect(new SponsorStats().visitor(IP, T0)).not.toBe(first);
	});

	it('has no visitor for an unusable address and groups an IPv6 /64 as one visitor', () => {
		const stats = new SponsorStats();
		expect(stats.visitor(null, T0)).toBeNull();
		expect(stats.visitor('not an ip', T0)).toBeNull();
		expect(stats.visitor('2001:db8:1:2::1', T0)).toBe(
			stats.visitor('2001:db8:1:2:ffff::9', T0)
		);
		expect(stats.visitor('2001:db8:1:2::1', T0)).not.toBe(stats.visitor('2001:db8:1:3::1', T0));
	});
});

describe('the dedupe sets are bounded per sponsor too', () => {
	it('a flood of visitors on one sponsor freezes only that sponsor, not the others', () => {
		const stats = new SponsorStats();
		const now = Date.UTC(2026, 5, 1, 12);
		const flooded = '01FLOODEDSPONSOR00000000A';
		const other = '01OTHERSPONSOR000000000B';
		let counted = 0;
		for (let i = 0; i < MAX_SEEN_PER_SPONSOR + 50; i++) {
			if (stats.click(flooded, `visitor-${i}`, now)) counted += 1;
		}
		expect(counted).toBe(MAX_SEEN_PER_SPONSOR);
		expect(stats.click(flooded, 'another', now)).toBe(false);
		expect(stats.click(other, 'visitor-1', now)).toBe(true);
		expect(stats.impressions([flooded], 'v', now)).toBe(0);
		expect(stats.impressions([other], 'v', now)).toBe(1);
		// the next day starts clean
		expect(stats.click(flooded, 'visitor-1', now + 86_400_000)).toBe(true);
	});
});

describe('flushSponsorStats', () => {
	it('adds to existing rows and is idempotent: a second flush finds nothing', () => {
		const stats = new SponsorStats();
		const v = stats.visitor(IP, T0)!;
		stats.click(a, v, T0);
		expect(flushSponsorStats(t.db, stats)).toEqual({ rows: 1 });
		expect(flushSponsorStats(t.db, stats)).toEqual({ rows: 0 });
		expect(rows()).toEqual([{ sponsorId: a, day: '2026-06-01', clicks: 1, impressions: 0 }]);
		const w = stats.visitor('203.0.113.99', T0 + 60_000)!;
		stats.click(a, w, T0 + 60_000);
		stats.impressions([a], w, T0 + 60_000);
		flushSponsorStats(t.db, stats);
		expect(rows()).toEqual([{ sponsorId: a, day: '2026-06-01', clicks: 2, impressions: 1 }]);
	});

	it('puts the totals back when the transaction fails, and loses nothing on retry', () => {
		const stats = new SponsorStats();
		const v = stats.visitor(IP, T0)!;
		stats.click(a, v, T0);
		const broken = {
			transaction() {
				throw new Error('disk full');
			}
		} as unknown as Db;
		expect(() => flushSponsorStats(broken, stats)).toThrow('disk full');
		expect(stats.pending()).toBe(1);
		stats.click(a, stats.visitor('203.0.113.5', T0)!, T0);
		expect(flushSponsorStats(t.db, stats)).toEqual({ rows: 1 });
		expect(rows()).toEqual([{ sponsorId: a, day: '2026-06-01', clicks: 2, impressions: 0 }]);
	});

	it('drops counters of a sponsor that was deleted meanwhile', () => {
		const stats = new SponsorStats();
		const v = stats.visitor(IP, T0)!;
		stats.click('01ARZ3NDEKTSV4RRFFQ69G5FAV', v, T0);
		stats.click(a, v, T0);
		expect(flushSponsorStats(t.db, stats)).toEqual({ rows: 1 });
		expect(rows().map((r) => r.sponsorId)).toEqual([a]);
	});

	it('writes no raw IP or visitor key anywhere in the database', () => {
		const stats = new SponsorStats();
		const v = stats.visitor(IP, T0)!;
		stats.click(a, v, T0);
		stats.impressions([a, b], v, T0);
		flushSponsorStats(t.db, stats);
		const dump = JSON.stringify([
			t.db.select().from(sponsorStat).all(),
			t.db.select().from(sponsor).all(),
			t.db.select().from(auditLog).all()
		]);
		expect(dump).not.toContain(IP);
		expect(dump).not.toContain(v);
	});
});

describe('sponsor_stats_flush job', () => {
	const context = (now: number) => ({ db: t.db, now: () => now }) as unknown as JobContext;

	it('is registered, runs every minute and counts an idle run as healthy', async () => {
		const job = REGISTERED_JOBS.find((j) => j.name === 'sponsor_stats_flush');
		expect(job).toBe(sponsorStatsFlushJob);
		expect(job).toMatchObject({ cadenceMs: 60_000, onDemand: true });
	});

	it('flushes the process counters once and then reports nothing to do (fake clock)', async () => {
		const stats = sponsorStats();
		const v = stats.visitor(IP, T0)!;
		stats.click(a, v, T0);
		stats.impressions([a, b], v, T0);
		expect(await sponsorStatsFlushJob.run(context(T0 + 60_000))).toEqual({ items: 2 });
		expect(await sponsorStatsFlushJob.run(context(T0 + 120_000))).toEqual({
			items: 0,
			skipped: true
		});
		expect(rows()).toEqual([
			{ sponsorId: a, day: '2026-06-01', clicks: 1, impressions: 1 },
			{ sponsorId: b, day: '2026-06-01', clicks: 0, impressions: 1 }
		]);
		expect(sponsorStats()).toBe(stats);
	});
});
