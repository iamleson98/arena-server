import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openDatabase, type Db } from '../../src/lib/server/db/connection.ts';
import { migrateDb } from '../../src/lib/server/db/migrate.ts';
import { dbOptimizeJob } from '../../src/lib/server/db/jobs.ts';
import { syncJob } from '../../src/lib/server/db/schema.ts';
import { init } from '../../src/hooks.server.ts';
import { LockHeldError } from '../../src/lib/server/sync/lock.ts';
import { closeDb } from '../../src/lib/server/db/index.ts';
import { getSyncHealth } from '../../src/lib/server/sync/health.ts';
import { enqueueOutbox, OUTBOX_UNHANDLED_KEY } from '../../src/lib/server/sync/outbox.ts';
import { createSyncRuntime, startSync } from '../../src/lib/server/sync/runtime.ts';
import { getJson } from '../../src/lib/server/sync/state.ts';
import { CF_PURGE_KIND } from '../../src/lib/server/standings/purge.ts';
import { SyncLock } from '../../src/lib/server/sync/lock.ts';
import type { SyncConfig } from '../../src/lib/server/sync/types.ts';

let dir: string;
let db: Db;
let config: SyncConfig;
beforeEach(() => {
	dir = mkdtempSync(path.join(tmpdir(), 'sync-runtime-'));
	db = openDatabase(':memory:');
	migrateDb(db);
	config = {
		enabled: true,
		lockPath: path.join(dir, 'sync.lock.db'),
		tickMs: 1000
	};
});
afterEach(() => {
	db.$client.close();
	rmSync(dir, { recursive: true, force: true });
});

describe('sync runtime', () => {
	it('registers every job, holds the lock and releases it on stop', async () => {
		const runtime = createSyncRuntime(db, config);
		expect(existsSync(config.lockPath)).toBe(true);
		expect(
			db
				.select()
				.from(syncJob)
				.all()
				.map((j) => j.name)
				.sort()
		).toEqual([
			'arena_feed',
			'arena_leaderboard',
			'arena_ratings',
			'db_optimize',
			'live_projection',
			'season_clock',
			'sponsor_stats_flush',
			'standings_recompute',
			'sync_run_prune'
		]);
		expect(() => SyncLock.acquire(config.lockPath)).toThrow(LockHeldError);
		await runtime.stop();
		SyncLock.acquire(config.lockPath).release();
	});

	it('wires the cf_purge outbox handler (handled, not left waiting)', async () => {
		// Unset Cloudflare settings make the handler a logged no-op: no network call.
		vi.stubEnv('CLOUDFLARE_API_TOKEN', '');
		const runtime = createSyncRuntime(db, config);
		enqueueOutbox(
			db,
			{ kind: CF_PURGE_KIND, payload: { tags: ['season'] }, dedupeKey: 'p-1' },
			1
		);
		expect(await runtime.outbox.runDue(2)).toBe(1);
		expect(getJson<string[]>(db, OUTBOX_UNHANDLED_KEY)).toEqual([]);
		await runtime.stop();
		vi.unstubAllEnvs();
	});

	it('refuses a second runtime while the lock is held', async () => {
		const first = createSyncRuntime(db, config);
		const other = openDatabase(':memory:');
		migrateDb(other);
		expect(() => createSyncRuntime(other, config)).toThrow(LockHeldError);
		expect(other.select().from(syncJob).all()).toHaveLength(0);
		other.$client.close();
		await first.stop();
	});
});

describe('start-up switch', () => {
	const saved = { ...process.env };
	afterEach(() => {
		closeDb();
		for (const key of ['SYNC_ENABLED', 'DATABASE_PATH', 'SYNC_LOCK_PATH']) {
			if (saved[key] === undefined) delete process.env[key];
			else process.env[key] = saved[key];
		}
	});

	it('starts nothing unless SYNC_ENABLED is true', async () => {
		expect(startSync({ SYNC_ENABLED: 'false' })).toBe(false);
		expect(startSync({})).toBe(false);
		delete process.env.SYNC_ENABLED;
		await expect(init()).resolves.toBeUndefined();
		expect(db.select().from(syncJob).all()).toHaveLength(0);
		expect(getSyncHealth({ db }).sync.message).toBe('sync: disabled');
	});

	it('does not crash the portal when another instance holds the lock: it only serves', async () => {
		const holder = createSyncRuntime(db, config);
		const file = path.join(dir, 'app.db');
		const app = openDatabase(file);
		migrateDb(app);
		app.$client.close();
		process.env.DATABASE_PATH = file;
		process.env.SYNC_LOCK_PATH = config.lockPath;
		process.env.SYNC_ENABLED = 'true';
		await expect(init()).resolves.toBeUndefined();
		expect(startSync()).toBe(false);
		expect(getSyncHealth({ db }).sync).toEqual({
			state: 'lock_held',
			message: 'sync: not running (lock held)'
		});
		await holder.stop();
	});
});

describe('db_optimize job', () => {
	it('runs PRAGMA optimize and reports one item', async () => {
		const database = openDatabase(':memory:');
		migrateDb(database);
		const result = await dbOptimizeJob.run({
			db: database,
			config: {} as Parameters<typeof dbOptimizeJob.run>[0]['config'],
			now: () => 0,
			signal: new AbortController().signal
		});
		expect(result).toEqual({ items: 1 });
		expect(dbOptimizeJob.cadenceMs).toBe(3_600_000);
		database.$client.close();
	});
});
