import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Db } from '../../src/lib/server/db/connection.ts';
import { announcement, outbox } from '../../src/lib/server/db/schema.ts';
import { createAnnouncement, listActive } from '../../src/lib/server/participation/index.ts';
import { HOUR, NOW, auditActions, newDb } from './helpers.ts';

let db: Db;
beforeEach(() => {
	db = newDb();
});
afterEach(() => db.$client.close());

const create = (over: Record<string, unknown> = {}, at = NOW) =>
	createAnnouncement(db, { textVi: 'Xin chào', textEn: 'Hello', ...over }, 'admin', at);

describe('createAnnouncement', () => {
	it('stores a banner and audits it', () => {
		const result = create();
		if (!result.ok) throw new Error('create');
		expect(result).toEqual({ ok: true, announcementId: expect.any(String) });
		expect(db.select().from(announcement).get()).toMatchObject({
			textVi: 'Xin chào',
			textEn: 'Hello',
			startsAt: NOW,
			endsAt: null,
			authorId: 'admin'
		});
		expect(db.select().from(outbox).all()).toEqual([]);
		expect(auditActions(db)).toEqual(['announcement.create']);
	});

	it('limits both texts to 500 characters and needs both', () => {
		expect(create({ textVi: 'x'.repeat(501) })).toEqual({ ok: false, error: 'invalid_input' });
		expect(create({ textEn: 'x'.repeat(501) })).toEqual({ ok: false, error: 'invalid_input' });
		expect(create({ textEn: ' ' })).toEqual({ ok: false, error: 'invalid_input' });
		expect(create({ textVi: 'x'.repeat(500), textEn: 'y'.repeat(500) })).toMatchObject({
			ok: true
		});
	});

	it('refuses a window that ends before it starts or is already over', () => {
		expect(create({ startsAt: NOW + 10, endsAt: NOW + 5 })).toEqual({
			ok: false,
			error: 'invalid_window'
		});
		expect(create({ endsAt: NOW - 1 })).toEqual({ ok: false, error: 'invalid_window' });
	});
});

describe('active announcements (cached 60 s)', () => {
	it('shows the ones in their window, newest first, and caches for a minute', () => {
		create({ textEn: 'old', startsAt: NOW - 3 * HOUR });
		create({ textEn: 'ended', startsAt: NOW - 2 * HOUR, endsAt: NOW + 1000 });
		create({ textEn: 'later', startsAt: NOW + HOUR });
		expect(listActive(db, NOW).map((a) => a.textEn)).toEqual(['ended', 'old']);
		expect(listActive(db, NOW + 1500).map((a) => a.textEn)).toEqual(['ended', 'old']);
		expect(listActive(db, NOW + 61_000).map((a) => a.textEn)).toEqual(['old']);
		expect(listActive(db, NOW + 2 * HOUR).map((a) => a.textEn)).toEqual(['later', 'old']);
	});

	it('serves the cache inside the minute and refreshes after a new announcement', () => {
		create({ textEn: 'one' });
		expect(listActive(db, NOW)).toHaveLength(1);
		db.delete(announcement).run();
		expect(listActive(db, NOW + 30_000)).toHaveLength(1);
		create({ textEn: 'two' }, NOW + 40_000);
		expect(listActive(db, NOW + 40_000).map((a) => a.textEn)).toEqual(['two']);
	});
});
