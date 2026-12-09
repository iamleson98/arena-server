import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { reanchorFeedNow } from '../../src/lib/features/admin/sync/store.server.ts';
import { ArenaConfigError } from '../../src/lib/server/arena/errors.ts';
import { ARENA_FEED_JOB, FEED_SEQ_KEY } from '../../src/lib/server/arena/types.ts';
import type { Db } from '../../src/lib/server/db/connection.ts';
import { auditLog, game, syncJob } from '../../src/lib/server/db/schema.ts';
import { logger } from '../../src/lib/server/http/logger.ts';
import { lastErrorKey, lastSuccessKey } from '../../src/lib/server/sync/health.ts';
import { createArenaFeedJob, FENCE_MISMATCH } from '../../src/lib/server/sync/jobs/arena-feed.ts';
import { feedFenceBroken } from '../../src/lib/server/sync/reanchor.ts';
import { getState, setJson } from '../../src/lib/server/sync/state.ts';
import { actions } from '../../src/routes/admin/sync/+page.server.ts';
import { gameJson } from '../arena/fixtures.ts';
import { makeEvent, ORIGIN } from '../auth/harness.ts';
import { FakeArena, jobContext, T0, testDb, useFakeClock } from '../sync/arena-world.ts';

let db: Db;
let arena: FakeArena;
const reanchor = (client = () => arena.client) => reanchorFeedNow(db, client, 'user:1', T0 + 10);
const audits = () =>
	db
		.select({ action: auditLog.action })
		.from(auditLog)
		.all()
		.map((r) => r.action);
const games = (from: number, to: number, prefix = 'g') =>
	Array.from({ length: to - from + 1 }, (_, i) =>
		gameJson(from + i, { id: `${prefix}${String(from + i).padStart(7, '0')}` })
	);
const failFence = (at: number) =>
	setJson(db, lastErrorKey(ARENA_FEED_JOB), { at, message: `${FENCE_MISMATCH} at seq 6` }, at);

beforeEach(async () => {
	useFakeClock();
	vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
	db = testDb();
	db.insert(syncJob)
		.values({ name: ARENA_FEED_JOB, cadenceMs: 5000, nextRunAt: T0 + 60_000 })
		.run();
	arena = new FakeArena();
	arena.games = games(1, 6);
	await createArenaFeedJob(() => arena.client).run(jobContext(db));
	arena.games = [...games(1, 4), ...games(5, 5, 'n')];
});
afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
	db.$client.close();
});

describe('admin: re-anchor the feed', () => {
	it('is refused while the feed is not stopped by its fence', async () => {
		expect(await reanchor()).toEqual({ ok: false, reason: 'not-broken' });
		setJson(db, lastErrorKey(ARENA_FEED_JOB), { at: T0, message: 'arena down' }, T0);
		expect(await reanchor()).toEqual({ ok: false, reason: 'not-broken' });
		// a fence failure the feed has since recovered from
		failFence(T0);
		setJson(db, lastSuccessKey(ARENA_FEED_JOB), T0 + 1, T0 + 1);
		expect(await reanchor()).toEqual({ ok: false, reason: 'not-broken' });
		expect([arena.gameCalls().length, audits().length]).toEqual([0, 0]);
	});

	it('re-anchors once, audited, clears the fence error and makes the feed due', async () => {
		failFence(T0 + 5);
		expect(feedFenceBroken(db)).toBe(true);
		const outcome = await reanchor();
		expect(outcome).toMatchObject({
			ok: true,
			result: { from: 6, to: 4, droppedGames: ['g0000005', 'g0000006'] }
		});
		expect(audits()).toEqual(['arena.feed_reanchor']);
		expect(feedFenceBroken(db)).toBe(false);
		expect(getState(db, lastErrorKey(ARENA_FEED_JOB))).toBeUndefined();
		expect(
			db.select().from(syncJob).where(eq(syncJob.name, ARENA_FEED_JOB)).get()
		).toMatchObject({
			nextRunAt: T0 + 10
		});
		expect(await reanchor()).toEqual({ ok: false, reason: 'not-broken' });
	});

	it('changes nothing when arena cannot be reached or is not configured', async () => {
		failFence(T0 + 5);
		arena.override = () => {
			throw new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } });
		};
		expect(await reanchor()).toMatchObject({
			ok: false,
			reason: 'failed',
			message: expect.stringMatching(/network error \(ECONNREFUSED\)/)
		});
		const unconfigured = await reanchor(() => {
			throw new ArenaConfigError('set ARENA_API_URL and ARENA_API_KEY_FILE');
		});
		expect(unconfigured).toMatchObject({ ok: false, reason: 'failed' });
		expect([getState(db, FEED_SEQ_KEY), db.select().from(game).all().length]).toEqual(['6', 6]);
		expect(audits()).toEqual([]);
	});

	it('asks for the step-up itself', async () => {
		const made = makeEvent({
			url: `${ORIGIN}/admin/sync?/reanchor`,
			route: '/admin/sync',
			method: 'POST',
			form: {},
			locals: {
				user: {
					id: 1,
					displayName: 'Boss',
					emailVerified: true,
					roles: ['player', 'admin'],
					permissions: ['admin:access']
				},
				session: {
					id: 's',
					userId: 1,
					createdAt: T0,
					expiresAt: T0 + 3_600_000,
					adminVerifiedUntil: null
				}
			}
		});
		await expect(actions.reanchor(made.event as never)).rejects.toMatchObject({
			status: 403,
			body: { code: 'step_up_required' }
		});
	});
});
