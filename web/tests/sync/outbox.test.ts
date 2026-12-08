import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { openDatabase, type Db } from '../../src/lib/server/db/connection.ts';
import { migrateDb } from '../../src/lib/server/db/migrate.ts';
import { outbox } from '../../src/lib/server/db/schema.ts';
import { getJson } from '../../src/lib/server/sync/state.ts';
import {
	OUTBOX_UNHANDLED_KEY,
	OutboxRunner,
	enqueueOutbox
} from '../../src/lib/server/sync/outbox.ts';

let db: Db;
let runner: OutboxRunner;
const NOW = 1_000_000;
beforeEach(() => {
	db = openDatabase(':memory:');
	migrateDb(db);
	runner = new OutboxRunner(db);
});
afterEach(() => db.$client.close());

const row = (key: string) => db.select().from(outbox).where(eq(outbox.dedupeKey, key)).get()!;

describe('outbox', () => {
	it('dedupes by key, also inside a transaction', () => {
		expect(enqueueOutbox(db, { kind: 'test', payload: { n: 1 }, dedupeKey: 'k' }, NOW)).toBe(
			true
		);
		expect(enqueueOutbox(db, { kind: 'test', payload: { n: 2 }, dedupeKey: 'k' }, NOW)).toBe(
			false
		);
		db.transaction((tx) => {
			expect(enqueueOutbox(tx, { kind: 'test', payload: {}, dedupeKey: 'k' }, NOW)).toBe(
				false
			);
		});
		expect(db.select().from(outbox).all()).toHaveLength(1);
	});

	it('does not enqueue when the transition rolls back', () => {
		expect(() =>
			db.transaction((tx) => {
				enqueueOutbox(tx, { kind: 'test', payload: {}, dedupeKey: 'rolled' }, NOW);
				throw new Error('rollback');
			})
		).toThrow();
		expect(db.select().from(outbox).all()).toHaveLength(0);
	});

	it('runs the handler of the kind exactly once and marks the row done', async () => {
		const handler = vi.fn(async () => undefined);
		runner.register('test', handler);
		enqueueOutbox(db, { kind: 'test', payload: { id: 1 }, dedupeKey: 'a' }, NOW);
		expect(await runner.runDue(NOW)).toBe(1);
		expect(await runner.runDue(NOW + 10 ** 7)).toBe(0);
		expect(handler).toHaveBeenCalledWith({ id: 1 });
		expect(row('a')).toMatchObject({ status: 'done', attempts: 1, processedAt: NOW });
	});

	it('retries with backoff and gives up after eight attempts', async () => {
		runner.register('test', async () => {
			throw new Error('down');
		});
		enqueueOutbox(db, { kind: 'test', payload: {}, dedupeKey: 'a' }, NOW);
		await runner.runDue(NOW);
		expect(row('a')).toMatchObject({
			status: 'pending',
			attempts: 1,
			nextAttemptAt: NOW + 30_000,
			lastError: 'down'
		});
		expect(await runner.runDue(NOW + 1000)).toBe(0);
		let at = NOW + 30_000;
		for (let i = 2; i <= 8; i++) {
			await runner.runDue(at);
			at = row('a').nextAttemptAt;
		}
		expect(row('a')).toMatchObject({ status: 'failed', attempts: 8 });
	});

	it('leaves a row without a handler untouched until one is registered', async () => {
		enqueueOutbox(db, { kind: 'later', payload: {}, dedupeKey: 'a' }, NOW);
		expect(await runner.runDue(NOW)).toBe(0);
		expect(row('a')).toMatchObject({ status: 'pending', attempts: 0 });
		const handler = vi.fn(async () => undefined);
		runner.register('later', handler);
		await runner.runDue(NOW);
		expect(handler).toHaveBeenCalledOnce();
	});

	it('surfaces pending rows whose kind has no handler', async () => {
		enqueueOutbox(db, { kind: 'email', payload: {}, dedupeKey: 'a' }, NOW);
		enqueueOutbox(db, { kind: 'pm_all', payload: {}, dedupeKey: 'b' }, NOW);
		runner.register('pm_all', async () => undefined);
		await runner.runDue(NOW);
		expect(getJson<string[]>(db, OUTBOX_UNHANDLED_KEY)).toEqual(['email']);
		runner.register('email', async () => undefined);
		await runner.runDue(NOW);
		expect(getJson<string[]>(db, OUTBOX_UNHANDLED_KEY)).toEqual([]);
	});

	it('times a hung handler out and retries it later', async () => {
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
		runner.register('test', () => new Promise<void>(() => undefined));
		enqueueOutbox(db, { kind: 'test', payload: {}, dedupeKey: 'a' }, NOW);
		const pass = runner.runDue(NOW);
		await vi.advanceTimersByTimeAsync(30_000);
		await pass;
		vi.useRealTimers();
		expect(row('a')).toMatchObject({
			status: 'pending',
			attempts: 1,
			lastError: 'outbox handler "test" timed out'
		});
	});

	it('ignores a second pass while one is running', async () => {
		let release!: () => void;
		runner.register('test', () => new Promise<void>((resolve) => (release = resolve)));
		enqueueOutbox(db, { kind: 'test', payload: {}, dedupeKey: 'a' }, NOW);
		const first = runner.runDue(NOW);
		expect(await runner.runDue(NOW)).toBe(0);
		release();
		expect(await first).toBe(1);
	});
});
