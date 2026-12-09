import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runJobNow } from '../../src/lib/features/admin/sync/store.server.ts';
import { auditLog, syncJob } from '../../src/lib/server/db/schema.ts';
import { tempDb, type TestDb } from '../standings/world.ts';

const NOW = Date.UTC(2026, 11, 1);
let t: TestDb;
beforeEach(() => {
	t = tempDb();
	t.db
		.insert(syncJob)
		.values({ name: 'arena_feed', cadenceMs: 5000, nextRunAt: NOW + 5000 })
		.run();
	t.db
		.insert(syncJob)
		.values({ name: 'off', cadenceMs: 5000, nextRunAt: NOW + 5000, enabled: false })
		.run();
});
afterEach(() => t.close());

describe('run now', () => {
	it('makes an enabled job due once, audited, and refuses a job that is off, due or unknown', () => {
		expect(runJobNow(t.db, 'user:1', 'arena_feed', NOW)).toBe(true);
		expect(
			t.db
				.select()
				.from(syncJob)
				.all()
				.find((j) => j.name === 'arena_feed')?.nextRunAt
		).toBe(NOW);
		expect(runJobNow(t.db, 'user:1', 'arena_feed', NOW)).toBe(false);
		expect(runJobNow(t.db, 'user:1', 'off', NOW)).toBe(false);
		expect(runJobNow(t.db, 'user:1', 'nope', NOW)).toBe(false);
		expect(
			t.db
				.select()
				.from(auditLog)
				.all()
				.map((r) => [r.action, r.target])
		).toEqual([['sync.run_now', 'arena_feed']]);
	});
});
