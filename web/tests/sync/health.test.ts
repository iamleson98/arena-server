import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDatabase, type Db } from '../../src/lib/server/db/connection.ts';
import { migrateDb } from '../../src/lib/server/db/migrate.ts';
import { outbox, syncJob, syncRun } from '../../src/lib/server/db/schema.ts';
import {
	STALE_FACTOR,
	getSyncHealth,
	isStale,
	lastCheckKey,
	lastErrorKey,
	lastSuccessKey
} from '../../src/lib/server/sync/health.ts';
import { setSyncRuntimeState } from '../../src/lib/server/sync/status.ts';
import { OUTBOX_UNHANDLED_KEY } from '../../src/lib/server/sync/outbox.ts';
import { setJson } from '../../src/lib/server/sync/state.ts';

let db: Db;
const NOW = 10_000_000;
beforeEach(() => {
	db = openDatabase(':memory:');
	migrateDb(db);
});
afterEach(() => db.$client.close());

describe('isStale', () => {
	it('turns stale after three times the cadence', () => {
		expect(STALE_FACTOR).toBe(3);
		expect(isStale(NOW - 3 * 60_000, 60_000, NOW)).toBe(false);
		expect(isStale(NOW - 3 * 60_000 - 1, 60_000, NOW)).toBe(true);
	});

	it('is stale before the first success', () => {
		expect(isStale(null, 60_000, NOW)).toBe(true);
	});
});

describe('getSyncHealth', () => {
	it('reports lag, last error and last run per job', () => {
		db.insert(syncJob)
			.values({ name: 'sponsor_stats_flush', cadenceMs: 120_000, nextRunAt: NOW + 5 })
			.run();
		db.insert(syncJob)
			.values({ name: 'standings_recompute', cadenceMs: 15_000, nextRunAt: NOW })
			.run();
		db.insert(syncRun)
			.values({
				id: 'r1',
				jobName: 'standings_recompute',
				startedAt: NOW - 1,
				status: 'failed'
			})
			.run();
		setJson(db, lastSuccessKey('sponsor_stats_flush'), NOW - 60_000, NOW);
		setJson(db, lastSuccessKey('standings_recompute'), NOW - 100_000, NOW);
		setJson(
			db,
			lastErrorKey('standings_recompute'),
			{ at: NOW - 5000, message: 'network error' },
			NOW
		);
		const health = getSyncHealth({ db, now: NOW });
		expect(health).toMatchObject({ available: true, generatedAt: NOW });
		expect(health.jobs.map((j) => j.name)).toEqual([
			'sponsor_stats_flush',
			'standings_recompute'
		]);
		expect(health.jobs[0]).toMatchObject({ lagMs: 60_000, stale: false, lastRunStatus: null });
		expect(health.jobs[1]).toMatchObject({
			lagMs: 100_000,
			stale: true,
			lastRunStatus: 'failed',
			lastError: { message: 'network error' }
		});
	});

	it('counts an idle check as healthy only for on-demand jobs, and never as a success', () => {
		db.insert(syncJob)
			.values({ name: 'standings_recompute', cadenceMs: 15_000, nextRunAt: NOW })
			.run();
		db.insert(syncJob)
			.values({ name: 'sponsor_stats_flush', cadenceMs: 120_000, nextRunAt: NOW })
			.run();
		db.insert(syncJob).values({ name: 'legacy_poll', cadenceMs: 60_000, nextRunAt: NOW }).run();
		for (const name of ['standings_recompute', 'sponsor_stats_flush', 'legacy_poll']) {
			setJson(db, lastCheckKey(name), NOW - 1000, NOW);
		}
		const jobs = new Map(getSyncHealth({ db, now: NOW }).jobs.map((j) => [j.name, j]));
		expect(jobs.get('standings_recompute')).toMatchObject({
			stale: false,
			lastSuccessAt: null,
			lagMs: null
		});
		expect(jobs.get('sponsor_stats_flush')?.stale).toBe(false);
		expect(jobs.get('legacy_poll')).toMatchObject({
			stale: true,
			lastCheckAt: NOW - 1000
		});
	});

	it('exposes the runtime state of this process', () => {
		setSyncRuntimeState('lock_held');
		expect(getSyncHealth({ db, now: NOW }).sync.message).toBe('sync: not running (lock held)');
		setSyncRuntimeState('disabled');
	});

	it.each(['season_clock', 'standings_recompute', 'live_projection', 'sponsor_stats_flush'])(
		'counts an idle check of the registered on-demand job %s as healthy',
		(name) => {
			db.insert(syncJob).values({ name, cadenceMs: 1000, nextRunAt: NOW }).run();
			setJson(db, lastCheckKey(name), NOW - 1000, NOW);
			expect(getSyncHealth({ db, now: NOW }).jobs.find((j) => j.name === name)).toMatchObject(
				{
					lastSuccessAt: null,
					stale: false
				}
			);
			setJson(db, lastCheckKey(name), NOW - 3001, NOW);
			expect(getSyncHealth({ db, now: NOW }).jobs.find((j) => j.name === name)?.stale).toBe(
				true
			);
		}
	);

	it('keeps the real staleness of a job that is not on demand', () => {
		db.insert(syncJob).values({ name: 'legacy_poll', cadenceMs: 60_000, nextRunAt: NOW }).run();
		setJson(db, lastCheckKey('legacy_poll'), NOW - 1000, NOW);
		expect(
			getSyncHealth({ db, now: NOW }).jobs.find((j) => j.name === 'legacy_poll')?.stale
		).toBe(true);
	});

	it('reports the oldest pending outbox row and the kinds nobody handles', () => {
		db.insert(outbox)
			.values({
				id: 'o1',
				kind: 'email',
				payload: {},
				dedupeKey: 'k1',
				nextAttemptAt: 0,
				createdAt: NOW - 4000
			})
			.run();
		setJson(db, OUTBOX_UNHANDLED_KEY, ['email'], NOW);
		expect(getSyncHealth({ db, now: NOW }).outbox).toEqual({
			oldestPendingAgeMs: 4000,
			unhandledKinds: ['email']
		});
	});

	it('never throws when the database is unavailable', () => {
		db.$client.close();
		expect(getSyncHealth({ db, now: NOW })).toMatchObject({ available: false, jobs: [] });
		db = openDatabase(':memory:');
	});
});
