import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { announcement, outbox } from '../../src/lib/server/db/schema.ts';
import {
	TEAM_PM_KIND,
	createAnnouncement,
	listActive,
	registerParticipationHandlers
} from '../../src/lib/server/participation/index.ts';
import { OutboxRunner } from '../../src/lib/server/sync/outbox.ts';
import { TEAM_ID } from '../mock-lichess/fixtures.ts';
import { createHarness, type Harness } from '../sync/harness.ts';
import { HOUR, NOW, auditActions } from './helpers.ts';

let h: Harness;
beforeEach(async () => {
	h = await createHarness();
});
afterEach(() => h.close());

const create = (over: Record<string, unknown> = {}, at = NOW) =>
	createAnnouncement(h.db, { textVi: 'Xin chào', textEn: 'Hello', ...over }, 'admin', at);

describe('createAnnouncement', () => {
	it('stores a banner and audits it', () => {
		const result = create();
		expect(result).toMatchObject({ ok: true, outboxQueued: false });
		expect(h.db.select().from(announcement).get()).toMatchObject({
			textVi: 'Xin chào',
			textEn: 'Hello',
			startsAt: NOW,
			endsAt: null,
			authorId: 'admin',
			outboxId: null
		});
		expect(auditActions(h.db)).toEqual(['announcement.create']);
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
		expect(listActive(h.db, NOW).map((a) => a.textEn)).toEqual(['ended', 'old']);
		expect(listActive(h.db, NOW + 1500).map((a) => a.textEn)).toEqual(['ended', 'old']);
		expect(listActive(h.db, NOW + 61_000).map((a) => a.textEn)).toEqual(['old']);
		expect(listActive(h.db, NOW + 2 * HOUR).map((a) => a.textEn)).toEqual(['later', 'old']);
	});

	it('serves the cache inside the minute and refreshes after a new announcement', () => {
		create({ textEn: 'one' });
		expect(listActive(h.db, NOW)).toHaveLength(1);
		h.db.delete(announcement).run();
		expect(listActive(h.db, NOW + 30_000)).toHaveLength(1);
		create({ textEn: 'two' }, NOW + 40_000);
		expect(listActive(h.db, NOW + 40_000).map((a) => a.textEn)).toEqual(['two']);
	});
});

describe('team private message', () => {
	const withPm = (over: Record<string, unknown> = {}, at = NOW) =>
		create({ sendTeamPm: true, teamId: TEAM_ID, ...over }, at);

	it('writes one outbox row with a dedupe key and links it', () => {
		const result = withPm();
		if (!result.ok) throw new Error('create');
		const [row] = h.db.select().from(outbox).all();
		expect(row).toMatchObject({ kind: TEAM_PM_KIND, status: 'pending' });
		expect(row?.dedupeKey).toBe(`${TEAM_PM_KIND}:${result.announcementId}`);
		expect(row?.payload).toEqual({ teamId: TEAM_ID, message: 'Xin chào\n\nHello' });
		expect(
			h.db.select().from(announcement).where(eq(announcement.id, result.announcementId)).get()
				?.outboxId
		).toBe(row?.id);
	});

	it('needs a team', () => {
		expect(create({ sendTeamPm: true })).toEqual({ ok: false, error: 'team_required' });
	});

	it('is rate limited to one per hour, and a refusal writes nothing', () => {
		expect(withPm()).toMatchObject({ ok: true });
		const limited = withPm({}, NOW + 59 * 60_000);
		expect(limited).toEqual({ ok: false, error: 'rate_limited', retryAt: NOW + HOUR });
		expect(h.db.select().from(outbox).all()).toHaveLength(1);
		expect(h.db.select().from(announcement).all()).toHaveLength(1);
		expect(withPm({}, NOW + HOUR + 1)).toMatchObject({ ok: true });
		// a plain banner is never limited
		expect(create({}, NOW + HOUR + 2)).toMatchObject({ ok: true });
	});

	it('the handler sends pm-all through the organizer token and marks the row done', async () => {
		withPm();
		const runner = new OutboxRunner(h.db);
		registerParticipationHandlers(runner, h.client);
		expect(await runner.runDue(NOW)).toBe(1);
		const sent = h.mock.requests.filter((r) => r.path.endsWith('/pm-all'));
		expect(sent).toHaveLength(1);
		expect(sent[0]).toMatchObject({ method: 'POST', path: `/team/${TEAM_ID}/pm-all` });
		expect(sent[0]?.authorization).toBe('Bearer organizer-secret');
		expect(new URLSearchParams(sent[0]?.body).get('message')).toBe('Xin chào\n\nHello');
		expect(h.db.select().from(outbox).get()).toMatchObject({ status: 'done', attempts: 1 });
		expect(await runner.runDue(NOW + HOUR)).toBe(0);
	});

	it('a Lichess failure leaves the row pending for a retry', async () => {
		withPm();
		h.mock.behaviour.serverError = { count: 50, status: 500 };
		const runner = new OutboxRunner(h.db);
		registerParticipationHandlers(runner, h.client);
		await runner.runDue(NOW);
		const row = h.db.select().from(outbox).get();
		expect(row).toMatchObject({ status: 'pending', attempts: 1 });
		expect(row?.lastError).toBeTruthy();
		expect(row?.nextAttemptAt).toBeGreaterThan(NOW);
	});
});
