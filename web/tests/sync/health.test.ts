import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDatabase, type Db } from '../../src/lib/server/db/connection.ts';
import { migrateDb } from '../../src/lib/server/db/migrate.ts';
import { outbox, syncJob, syncRun, tournament } from '../../src/lib/server/db/schema.ts';
import {
	LANE_PAUSE_KEY,
	STALE_FACTOR,
	getSyncHealth,
	isStale,
	lastErrorKey,
	lastSuccessKey
} from '../../src/lib/server/sync/health.ts';
import { setSyncRuntimeState } from '../../src/lib/server/sync/status.ts';
import { OUTBOX_UNHANDLED_KEY } from '../../src/lib/server/sync/outbox.ts';
import { setJson } from '../../src/lib/server/sync/state.ts';
import { ORGANIZER_TOKEN_KEY, lastCheckKey } from '../../src/lib/server/sync/health.ts';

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
	it('reports lag, last error, last run and the lane pause per job', () => {
		db.insert(syncJob)
			.values({ name: 'team_members', cadenceMs: 120_000, nextRunAt: NOW + 5 })
			.run();
		db.insert(syncJob)
			.values({ name: 'tournament_live', cadenceMs: 15_000, nextRunAt: NOW })
			.run();
		db.insert(syncRun)
			.values({ id: 'r1', jobName: 'tournament_live', startedAt: NOW - 1, status: 'failed' })
			.run();
		setJson(db, lastSuccessKey('team_members'), NOW - 60_000, NOW);
		setJson(db, lastSuccessKey('tournament_live'), NOW - 100_000, NOW);
		setJson(
			db,
			lastErrorKey('tournament_live'),
			{ at: NOW - 5000, message: 'network error' },
			NOW
		);
		setJson(db, LANE_PAUSE_KEY, { until: NOW + 30_000, backoffMs: 120_000 }, NOW);
		const health = getSyncHealth({ db, now: NOW });
		expect(health).toMatchObject({ available: true, lanePausedUntil: NOW + 30_000 });
		expect(health.jobs.map((j) => j.name)).toEqual(['team_members', 'tournament_live']);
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
			.values({ name: 'tournament_live', cadenceMs: 15_000, nextRunAt: NOW })
			.run();
		db.insert(syncJob)
			.values({ name: 'team_members', cadenceMs: 120_000, nextRunAt: NOW })
			.run();
		db.insert(syncJob)
			.values({ name: 'tournaments_discover', cadenceMs: 60_000, nextRunAt: NOW })
			.run();
		for (const name of ['tournament_live', 'team_members', 'tournaments_discover']) {
			setJson(db, lastCheckKey(name), NOW - 1000, NOW);
		}
		const jobs = new Map(getSyncHealth({ db, now: NOW }).jobs.map((j) => [j.name, j]));
		expect(jobs.get('tournament_live')).toMatchObject({
			stale: false,
			lastSuccessAt: null,
			lagMs: null
		});
		expect(jobs.get('team_members')?.stale).toBe(false);
		expect(jobs.get('tournaments_discover')).toMatchObject({
			stale: true,
			lastCheckAt: NOW - 1000
		});
	});

	it('exposes the runtime state, the organizer token status and the oldest recompute', () => {
		setSyncRuntimeState('lock_held');
		setJson(db, ORGANIZER_TOKEN_KEY, { status: 'undecryptable', at: NOW }, NOW);
		setJson(db, 'recompute:t:a', { at: NOW - 5000 }, NOW);
		setJson(db, 'recompute:flag:bob', { at: NOW - 9000 }, NOW);
		setJson(db, 'recompute:t:b', { at: NOW - 1000 }, NOW);
		const health = getSyncHealth({ db, now: NOW });
		expect(health.sync.message).toBe('sync: not running (lock held)');
		expect(health.organizerToken).toBe('undecryptable');
		expect(health.oldestRecomputeAgeMs).toBe(9000);
		setSyncRuntimeState('disabled');
	});

	it.each(['season_clock', 'standings_recompute', 'live_projection', 'organizer_intents'])(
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
		db.insert(syncJob)
			.values({ name: 'tournaments_discover', cadenceMs: 60_000, nextRunAt: NOW })
			.run();
		setJson(db, lastCheckKey('tournaments_discover'), NOW - 1000, NOW);
		expect(
			getSyncHealth({ db, now: NOW }).jobs.find((j) => j.name === 'tournaments_discover')
				?.stale
		).toBe(true);
	});

	it('reports the age of the oldest finished tournament without final results', () => {
		const base = { kind: 'arena', name: 'x', clock: '180+0', startsAt: 1, status: 'finished' };
		db.insert(tournament)
			.values({ ...base, id: 't1', lichessId: 'l1', finishedAt: NOW - 7000 })
			.run();
		db.insert(tournament)
			.values({ ...base, id: 't2', lichessId: 'l2', finishedAt: NOW - 3000 })
			.run();
		expect(getSyncHealth({ db, now: NOW }).oldestUnfinalizedAgeMs).toBe(7000);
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

	it('forgets a pause that has ended', () => {
		setJson(db, LANE_PAUSE_KEY, { until: NOW - 1, backoffMs: 1 }, NOW);
		expect(getSyncHealth({ db, now: NOW }).lanePausedUntil).toBeNull();
	});

	it('never throws when the database is unavailable', () => {
		db.$client.close();
		expect(getSyncHealth({ db, now: NOW })).toMatchObject({ available: false, jobs: [] });
		db = openDatabase(':memory:');
	});
});
