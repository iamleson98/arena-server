import { db as openDb, closeDb } from '../db/index.ts';
import { logger } from '../http/logger.ts';
import { CF_PURGE_KIND, cfPurgeHandler, countPurgeEverything } from '../standings/purge.ts';
import { readSyncConfig } from './config.ts';
import { REGISTERED_JOBS } from './jobs.ts';
import { LockHeldError, SyncLock } from './lock.ts';
import { setSyncRuntimeState } from './status.ts';
import { OutboxRunner } from './outbox.ts';
import { Scheduler } from './scheduler.ts';
import type { Db } from '../db/connection.ts';
import type { SyncConfig } from './types.ts';

export interface SyncRuntime {
	scheduler: Scheduler;
	outbox: OutboxRunner;
	stop(): Promise<void>;
}

/** Wires lock, jobs and outbox around a database; the caller owns `start`/`stop`. */
export function createSyncRuntime(
	database: Db,
	config: SyncConfig,
	options: { now?: () => number } = {}
): SyncRuntime {
	const lock = SyncLock.acquire(config.lockPath);
	try {
		const outbox = new OutboxRunner(database);
		outbox.register(
			CF_PURGE_KIND,
			cfPurgeHandler(process.env, fetch, {
				onPurgeEverything: () => countPurgeEverything(database, Date.now())
			})
		);
		const scheduler = new Scheduler({
			db: database,
			jobs: REGISTERED_JOBS,
			context: { db: database, config },
			outbox,
			now: options.now,
			tickMs: config.tickMs
		});
		scheduler.start();
		return {
			scheduler,
			outbox,
			async stop() {
				await scheduler.stop();
				lock.release();
			}
		};
	} catch (error) {
		lock.release();
		throw error;
	}
}

let current: SyncRuntime | undefined;

/**
 * Starts the sync engine of this process when `SYNC_ENABLED=true`; returns whether it runs.
 * When another instance holds the lock the portal keeps serving the mirror: nothing is started,
 * the health view says `sync: not running (lock held)`.
 */
export function startSync(env: NodeJS.ProcessEnv = process.env): boolean {
	const config = readSyncConfig(env);
	if (!config.enabled) {
		setSyncRuntimeState('disabled');
		return false;
	}
	if (current) return true;
	const database = openDb();
	try {
		current = createSyncRuntime(database, config);
	} catch (error) {
		if (error instanceof LockHeldError) {
			setSyncRuntimeState('lock_held');
			logger.warn(
				'sync not started: another instance holds the lock; serving the mirror only'
			);
			return false;
		}
		throw error;
	}
	setSyncRuntimeState('running');
	logger.info({ jobs: REGISTERED_JOBS.map((job) => job.name) }, 'sync engine started');
	return true;
}

/** The running engine of this process, if there is one. */
export const runningSync = (): SyncRuntime | undefined => current;

/** Stops the tick, aborts streams at the last committed batch, releases the lock, closes the DB. */
export async function stopSync(): Promise<void> {
	const runtime = current;
	current = undefined;
	if (!runtime) return;
	await runtime.stop();
	setSyncRuntimeState('stopped');
	closeDb();
	logger.info('sync engine stopped');
}
