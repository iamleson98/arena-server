import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { auditLog, sponsor, sponsorStat } from '../../src/lib/server/db/schema.ts';
import {
	PUBLIC_CACHE_MS,
	SponsorError,
	createSponsor,
	deleteSponsor,
	listForAdmin,
	listPublic,
	redirectTarget,
	reorder,
	setActive,
	updateSponsor
} from '../../src/lib/server/sponsors/service.ts';
import { GENESIS_HASH } from '../../src/lib/server/standings/audit.ts';
import { tempDb, type TestDb } from '../standings/world.ts';

const DAY = 24 * 60 * 60 * 1000;
const T0 = Date.UTC(2026, 5, 1, 12);
let t: TestDb;
beforeEach(() => {
	t = tempDb();
});
afterEach(() => t.close());

const base = { name: 'Acme', tier: 'gold', linkUrl: 'https://acme.example.com' } as const;
const make = (extra: Record<string, unknown> = {}, now = T0) =>
	createSponsor(t.db, 'admin1', { ...base, ...extra } as never, now).id;
const audits = () => t.db.select().from(auditLog).all();
const flat = (now = T0) =>
	Object.values(listPublic(t.db, now))
		.flat()
		.map((s) => s.name);
const errorOf = (fn: () => unknown): SponsorError => {
	try {
		fn();
	} catch (error) {
		if (error instanceof SponsorError) return error;
		throw error;
	}
	throw new Error('did not throw');
};

describe('createSponsor', () => {
	it('stores the sponsor and one audit row in the same transaction', () => {
		const id = make({ blurbVi: 'Xin chào', blurbEn: 'Hello', sortOrder: 3 });
		const row = t.db.select().from(sponsor).where(eq(sponsor.id, id)).get()!;
		expect(row).toMatchObject({
			name: 'Acme',
			tier: 'gold',
			linkUrl: 'https://acme.example.com/',
			active: true,
			sortOrder: 3,
			createdAt: T0,
			updatedAt: T0,
			amount: null,
			currency: 'VND',
			showAmount: false
		});
		expect(id).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
		const [entry, ...rest] = audits();
		expect(rest).toEqual([]);
		expect(entry).toMatchObject({
			actor: 'admin1',
			action: 'sponsor.create',
			target: id,
			at: T0
		});
		expect(entry.prevHash).toBe(GENESIS_HASH);
	});

	it('rolls back everything when the audit row cannot be written, and writes nothing when invalid', () => {
		const before = t.db.select().from(sponsor).all().length;
		expect(errorOf(() => make({ linkUrl: 'http://acme.example.com' })).code).toBe('invalid');
		expect(errorOf(() => createSponsor(t.db, '', base, T0)).code).toBe('invalid');
		expect(t.db.select().from(sponsor).all()).toHaveLength(before);
		expect(audits()).toHaveLength(0);
	});

	it('reports the issues of an invalid input', () => {
		const error = errorOf(() => make({ name: 'A', blurbEn: 'x'.repeat(141) }));
		expect(error.issues.map((i) => `${i.path}:${i.message}`).sort()).toEqual([
			'blurbEn:max_140',
			'name:min_2'
		]);
	});
});

describe('updateSponsor', () => {
	it('changes only the given fields and audits the before and after', () => {
		const id = make();
		const result = updateSponsor(t.db, 'admin2', id, { name: 'Acme 2', sortOrder: 5 }, T0 + 1);
		expect(result).toEqual({ changed: true });
		expect(t.db.select().from(sponsor).get()).toMatchObject({
			name: 'Acme 2',
			tier: 'gold',
			sortOrder: 5,
			updatedAt: T0 + 1
		});
		const entry = audits().at(-1)!;
		expect(entry).toMatchObject({ actor: 'admin2', action: 'sponsor.update', target: id });
		expect(entry.payload).toEqual({
			changes: { name: { from: 'Acme', to: 'Acme 2' }, sortOrder: { from: 0, to: 5 } }
		});
	});

	it('is a no-op (no write, no audit) when nothing differs', () => {
		const id = make();
		expect(updateSponsor(t.db, 'admin1', id, { name: 'Acme', tier: 'gold' }, T0 + 5)).toEqual({
			changed: false
		});
		expect(audits()).toHaveLength(1);
		expect(t.db.select().from(sponsor).get()!.updatedAt).toBe(T0);
	});

	it('refuses an unknown sponsor, bad input and a window that ends before it starts', () => {
		const id = make({ startsAt: T0, endsAt: T0 + DAY });
		expect(errorOf(() => updateSponsor(t.db, 'a', 'nope', { name: 'Zed' }, T0)).code).toBe(
			'not_found'
		);
		expect(
			errorOf(() => updateSponsor(t.db, 'a', id, { linkUrl: 'javascript:1' }, T0)).code
		).toBe('invalid');
		expect(
			errorOf(() => updateSponsor(t.db, 'a', id, { endsAt: T0 - 1 }, T0)).issues[0].message
		).toBe('window_order');
		expect(audits()).toHaveLength(1);
	});

	it('sets and clears the logo and the window', () => {
		const id = make({ startsAt: T0, endsAt: T0 + DAY });
		const logo = { hash: 'a'.repeat(64), ext: 'png' } as const;
		updateSponsor(t.db, 'a', id, { logo, startsAt: null, endsAt: null }, T0);
		expect(t.db.select().from(sponsor).get()).toMatchObject({
			mediaHash: logo.hash,
			mediaExt: 'png',
			startsAt: null,
			endsAt: null
		});
		updateSponsor(t.db, 'a', id, { logo: null }, T0);
		expect(t.db.select().from(sponsor).get()).toMatchObject({
			mediaHash: null,
			mediaExt: null
		});
	});
});

describe('amount', () => {
	it('is stored, audited with before and after, and can be cleared', () => {
		const id = make({ amount: 5_000_000, currency: 'VND' });
		expect(audits()[0].payload).toMatchObject({
			amount: 5_000_000,
			currency: 'VND',
			showAmount: false
		});
		updateSponsor(
			t.db,
			'a',
			id,
			{ amount: 7_500_000, currency: 'USD', showAmount: true },
			T0 + 1
		);
		expect(audits().at(-1)!.payload).toEqual({
			changes: {
				amount: { from: 5_000_000, to: 7_500_000 },
				currency: { from: 'VND', to: 'USD' },
				showAmount: { from: false, to: true }
			}
		});
		updateSponsor(t.db, 'a', id, { amount: null, showAmount: false }, T0 + 2);
		expect(t.db.select().from(sponsor).get()).toMatchObject({
			amount: null,
			showAmount: false
		});
		expect(audits().at(-1)!.payload).toMatchObject({
			changes: { amount: { from: 7_500_000, to: null } }
		});
	});

	it('refuses to show a missing amount, including by clearing the amount of a shown one', () => {
		expect(errorOf(() => make({ showAmount: true })).issues[0].message).toBe('amount_required');
		const id = make({ amount: 10, showAmount: true });
		expect(
			errorOf(() => updateSponsor(t.db, 'a', id, { amount: null }, T0)).issues[0].message
		).toBe('amount_required');
		expect(t.db.select().from(sponsor).get()!.amount).toBe(10);
	});

	it('never leaks a private amount: not in the public list, its cache or an error', () => {
		const id = make({ amount: 987_654_321, showAmount: false });
		const publicList = JSON.stringify(listPublic(t.db, T0));
		expect(publicList).not.toContain('987654321');
		expect(publicList).not.toContain('amount');
		expect(publicList).not.toContain('currency');
		// Cached payload after a change that keeps it private.
		updateSponsor(t.db, 'a', id, { name: 'Acme 2' }, T0 + 1);
		expect(JSON.stringify(listPublic(t.db, T0 + 2))).not.toContain('987654321');
		const error = errorOf(() => updateSponsor(t.db, 'a', id, { amount: -987_654_321 }, T0));
		expect(JSON.stringify([error.message, error.issues])).not.toContain('987654321');
		const shownError = errorOf(() =>
			updateSponsor(t.db, 'a', id, { showAmount: 'yes' } as never, T0)
		);
		expect(JSON.stringify([shownError.message, shownError.issues])).not.toContain('987654321');
	});

	it('shows amount and currency publicly only when showAmount is on, and hides them again at once', () => {
		const id = make({ amount: 25_000_000, currency: 'VND', showAmount: true });
		expect(listPublic(t.db, T0).gold[0]).toMatchObject({ amount: 25_000_000, currency: 'VND' });
		updateSponsor(t.db, 'a', id, { showAmount: false }, T0 + 1);
		const hidden = listPublic(t.db, T0 + 2).gold[0];
		expect('amount' in hidden).toBe(false);
		expect('currency' in hidden).toBe(false);
	});

	it('sums the amounts per currency for the admin: active ones and all', () => {
		make({ name: 'AA', amount: 1000, currency: 'VND' });
		const b = make({ name: 'BB', amount: 500, currency: 'VND', active: false });
		make({ name: 'CC', amount: 2000, currency: 'USD' });
		make({ name: 'DD' });
		const { moneyTotals, sponsors } = listForAdmin(t.db, T0);
		expect(moneyTotals).toEqual(
			expect.arrayContaining([
				{ currency: 'VND', active: 1000, all: 1500 },
				{ currency: 'USD', active: 2000, all: 2000 }
			])
		);
		expect(moneyTotals).toHaveLength(2);
		expect(sponsors.find((s) => s.id === b)).toMatchObject({
			amount: 500,
			currency: 'VND',
			showAmount: false
		});
		expect(sponsors.find((s) => s.name === 'DD')).toMatchObject({
			amount: null,
			currency: 'VND'
		});
	});
});

describe('setActive, reorder, deleteSponsor', () => {
	it('setActive is a compare-and-set: the second identical call writes no audit row', () => {
		const id = make();
		expect(setActive(t.db, 'a', id, false, T0 + 1)).toBe(true);
		expect(setActive(t.db, 'a', id, false, T0 + 2)).toBe(false);
		expect(setActive(t.db, 'a', id, true, T0 + 3)).toBe(true);
		expect(audits().map((a) => a.action)).toEqual([
			'sponsor.create',
			'sponsor.active',
			'sponsor.active'
		]);
		expect(errorOf(() => setActive(t.db, 'a', 'nope', true, T0)).code).toBe('not_found');
	});

	it('reorder sets sort_order to the position and audits once', () => {
		const [a, b, c] = ['AA', 'BB', 'CC'].map((name) => make({ name }));
		expect(reorder(t.db, 'a', [c, a, b], T0 + 1)).toBe(true);
		const order = t.db.select().from(sponsor).all();
		expect(Object.fromEntries(order.map((s) => [s.name, s.sortOrder]))).toEqual({
			CC: 0,
			AA: 1,
			BB: 2
		});
		expect(audits().filter((e) => e.action === 'sponsor.reorder')).toHaveLength(1);
		expect(reorder(t.db, 'a', [c, a, b], T0 + 2)).toBe(false);
		expect(audits().filter((e) => e.action === 'sponsor.reorder')).toHaveLength(1);
		expect(errorOf(() => reorder(t.db, 'a', [a, a], T0)).code).toBe('bad_order');
		expect(errorOf(() => reorder(t.db, 'a', [a, 'nope'], T0)).code).toBe('bad_order');
	});

	it('soft delete hides the sponsor and keeps its figures', () => {
		const id = make();
		t.db
			.insert(sponsorStat)
			.values({ sponsorId: id, day: '2026-06-01', clicks: 2, impressions: 9 })
			.run();
		expect(deleteSponsor(t.db, 'a', id, { now: T0 + 1 })).toBe(true);
		expect(deleteSponsor(t.db, 'a', id, { now: T0 + 2 })).toBe(false);
		expect(t.db.select().from(sponsor).get()!.active).toBe(false);
		expect(t.db.select().from(sponsorStat).all()).toHaveLength(1);
		expect(audits().at(-1)).toMatchObject({
			action: 'sponsor.delete',
			payload: { mode: 'soft' }
		});
	});

	it('hard delete works only for a sponsor that has no counters', () => {
		const shown = make({ name: 'Shown' });
		t.db
			.insert(sponsorStat)
			.values({ sponsorId: shown, day: '2026-06-01', clicks: 0, impressions: 1 })
			.run();
		expect(errorOf(() => deleteSponsor(t.db, 'a', shown, { hard: true, now: T0 })).code).toBe(
			'has_stats'
		);
		const fresh = make({ name: 'Fresh' });
		expect(deleteSponsor(t.db, 'a', fresh, { hard: true, now: T0 })).toBe(true);
		expect(t.db.select().from(sponsor).where(eq(sponsor.id, fresh)).get()).toBeUndefined();
		expect(audits().at(-1)).toMatchObject({
			action: 'sponsor.delete',
			payload: { mode: 'hard' }
		});
		expect(errorOf(() => deleteSponsor(t.db, 'a', fresh, { hard: true, now: T0 })).code).toBe(
			'not_found'
		);
	});
});

describe('listPublic', () => {
	it('groups by tier (title, gold, silver, bronze) and sorts by sort order then name', () => {
		make({ name: 'Zeta', tier: 'silver', sortOrder: 1 });
		make({ name: 'Alpha', tier: 'silver', sortOrder: 1 });
		make({ name: 'First', tier: 'silver', sortOrder: 0 });
		make({ name: 'Brons', tier: 'bronze' });
		make({ name: 'Học Vui', tier: 'title' });
		make({ name: 'Gold', tier: 'gold' });
		const list = listPublic(t.db, T0);
		expect(Object.keys(list)).toEqual(['title', 'gold', 'silver', 'bronze']);
		expect(list.silver.map((s) => s.name)).toEqual(['First', 'Alpha', 'Zeta']);
		expect(list.title.map((s) => s.name)).toEqual(['Học Vui']);
	});

	it('exposes only what the page needs: no link, window, counters or actor', () => {
		const id = make({
			blurbVi: 'Xin chào',
			blurbEn: 'Hello',
			logo: { hash: 'b'.repeat(64), ext: 'webp' },
			startsAt: T0 - DAY,
			endsAt: T0 + DAY
		});
		const [entry] = listPublic(t.db, T0).gold;
		expect(entry).toEqual({
			id,
			name: 'Acme',
			tier: 'gold',
			blurbVi: 'Xin chào',
			blurbEn: 'Hello',
			logoUrl: `/media/sponsors/${'b'.repeat(64)}.webp`,
			href: `/r/${id}`
		});
		expect(JSON.stringify(entry)).not.toContain('acme.example.com');
	});

	it('never returns an inactive, expired or not yet started sponsor', () => {
		make({ name: 'Live' });
		make({ name: 'Off', active: false });
		make({ name: 'Expired', startsAt: T0 - 2 * DAY, endsAt: T0 - DAY });
		make({ name: 'Ends now', endsAt: T0 });
		make({ name: 'Future', startsAt: T0 + DAY });
		make({ name: 'Starts now', startsAt: T0 });
		expect(flat().sort()).toEqual(['Live', 'Starts now']);
		expect(flat(T0 + 2 * DAY)).toEqual(['Live', 'Starts now', 'Future'].sort());
	});

	it('is cached for a minute, and any mutation shows at once', () => {
		make({ name: 'One' });
		expect(flat()).toEqual(['One']);
		// A change behind the service's back is not seen until the cache expires.
		t.db.update(sponsor).set({ active: false }).run();
		expect(flat(T0 + 1000)).toEqual(['One']);
		expect(flat(T0 + PUBLIC_CACHE_MS)).toEqual([]);
		const id = make({ name: 'Two' }, T0 + PUBLIC_CACHE_MS);
		expect(flat(T0 + PUBLIC_CACHE_MS + 1)).toEqual(['Two']);
		updateSponsor(t.db, 'a', id, { name: 'Three' }, T0 + PUBLIC_CACHE_MS + 2);
		expect(flat(T0 + PUBLIC_CACHE_MS + 3)).toEqual(['Three']);
		setActive(t.db, 'a', id, false, T0 + PUBLIC_CACHE_MS + 4);
		expect(flat(T0 + PUBLIC_CACHE_MS + 5)).toEqual([]);
		setActive(t.db, 'a', id, true, T0 + PUBLIC_CACHE_MS + 6);
		expect(flat(T0 + PUBLIC_CACHE_MS + 7)).toEqual(['Three']);
		deleteSponsor(t.db, 'a', id, { now: T0 + PUBLIC_CACHE_MS + 8 });
		expect(flat(T0 + PUBLIC_CACHE_MS + 9)).toEqual([]);
		const [x, y] = ['XX', 'YY'].map((name) => make({ name }, T0 + PUBLIC_CACHE_MS + 10));
		expect(flat(T0 + PUBLIC_CACHE_MS + 11)).toEqual(['XX', 'YY']);
		reorder(t.db, 'a', [y, x], T0 + PUBLIC_CACHE_MS + 12);
		expect(flat(T0 + PUBLIC_CACHE_MS + 13)).toEqual(['YY', 'XX']);
	});

	it('keeps a separate cache per database', () => {
		make({ name: 'Here' });
		const other = tempDb();
		try {
			expect(Object.values(listPublic(other.db, T0)).flat()).toEqual([]);
			expect(flat()).toEqual(['Here']);
		} finally {
			other.close();
		}
	});
});

describe('redirectTarget', () => {
	it('returns the stored link only for a sponsor that is shown now', () => {
		const live = make({ name: 'Live', linkUrl: 'https://live.example.com/a?b=1' });
		const off = make({ name: 'Off', active: false });
		const expired = make({ name: 'Old', endsAt: T0 - 1 });
		expect(redirectTarget(t.db, live, T0)).toEqual({
			id: live,
			url: 'https://live.example.com/a?b=1'
		});
		expect(redirectTarget(t.db, off, T0)).toBeNull();
		expect(redirectTarget(t.db, expired, T0)).toBeNull();
		expect(redirectTarget(t.db, 'nope', T0)).toBeNull();
	});
});

describe('listForAdmin', () => {
	it('lists every sponsor with status, display host, counters per day and totals', () => {
		const live = make({ name: 'Live', linkUrl: 'https://münchen.de/' });
		const off = make({ name: 'Off', active: false });
		const old = make({ name: 'Old', endsAt: T0 - 1 });
		const soon = make({ name: 'Soon', startsAt: T0 + DAY });
		const stats = [
			[live, '2026-05-30', 1, 10],
			[live, '2026-06-01', 2, 20],
			[live, '2026-01-01', 100, 1000]
		] as const;
		for (const [sponsorId, day, clicks, impressions] of stats)
			t.db.insert(sponsorStat).values({ sponsorId, day, clicks, impressions }).run();
		const { sponsors } = listForAdmin(t.db, T0);
		const by = Object.fromEntries(sponsors.map((s) => [s.name, s]));
		expect([by.Live.status, by.Off.status, by.Old.status, by.Soon.status]).toEqual([
			'live',
			'inactive',
			'expired',
			'scheduled'
		]);
		expect(by.Live).toMatchObject({ displayHost: 'münchen.de', idn: true });
		expect(by.Live.totals).toEqual({ clicks: 103, impressions: 1030 });
		expect(by.Live.daily).toEqual([
			{ day: '2026-05-30', clicks: 1, impressions: 10 },
			{ day: '2026-06-01', clicks: 2, impressions: 20 }
		]);
		expect(by.Off.totals).toEqual({ clicks: 0, impressions: 0 });
		expect([off, old, soon].every((id) => sponsors.some((s) => s.id === id))).toBe(true);
	});
});
