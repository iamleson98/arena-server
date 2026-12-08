import { db as openDb, closeDb } from '../db/index.ts';
import { LichessClient } from '../lichess/client.ts';
import { Lane } from '../lichess/lane.ts';
import {
	EnvKeyOrganizerTokenProvider,
	parseTokenKey,
	type OrganizerTokenProvider,
	type OrganizerTokenStatus
} from '../lichess/token.ts';
import { logger } from '../http/logger.ts';
import { registerParticipationHandlers } from '../participation/announcements.ts';
import { CF_PURGE_KIND, cfPurgeHandler } from '../standings/purge.ts';
import { readSyncConfig } from './config.ts';
import { LANE_PAUSE_KEY, ORGANIZER_TOKEN_KEY } from './health.ts';
import { REGISTERED_JOBS } from './jobs/index.ts';
import { LockHeldError, SyncLock } from './lock.ts';
import { setSyncRuntimeState } from './status.ts';
import { OutboxRunner } from './outbox.ts';
import { Scheduler } from './scheduler.ts';
import { getJson, setJson } from './state.ts';
import type { Db } from '../db/connection.ts';
import type { SyncConfig } from './types.ts';

export interface SyncRuntime {
	scheduler: Scheduler;
	lane: Lane;
	/** The one client over the one request lane: the organizer actions of the console use it too. */
	client: LichessClient;
	tokens: OrganizerTokenProvider;
	outbox: OutboxRunner;
	stop(): Promise<void>;
}

/** Remembers the organizer token status for the health view whenever it changes. */
function recordTokenStatus(
	database: Db,
	inner: OrganizerTokenProvider,
	now: () => number
): OrganizerTokenProvider {
	let last: OrganizerTokenStatus | undefined;
	return {
		async current() {
			const state = await inner.current();
			if (state.status !== last) {
				last = state.status;
				setJson(database, ORGANIZER_TOKEN_KEY, { status: state.status, at: now() }, now());
			}
			return state;
		}
	};
}

/** Wires lock, lane, client, jobs and outbox around a database; the caller owns `start`/`stop`. */
export function createSyncRuntime(
	database: Db,
	config: SyncConfig,
	options: { tokens?: OrganizerTokenProvider; fetch?: typeof fetch; now?: () => number } = {}
): SyncRuntime {
	const lock = SyncLock.acquire(config.lockPath);
	try {
		const clock = options.now ?? Date.now;
		const tokens = recordTokenStatus(
			database,
			options.tokens ?? { current: () => Promise.resolve({ status: 'absent' }) },
			clock
		);
		const lane = new Lane({
			userAgent: config.userAgent,
			baseUrl: config.baseUrl,
			minGapMs: config.minGapMs,
			fetch: options.fetch,
			now: options.now,
			allowInsecure: config.allowInsecureBaseUrl,
			organizerToken: async () => {
				const state = await tokens.current();
				return state.status === 'valid' ? state.credential.token : undefined;
			},
			onPause: (pausedUntil, backoffMs) =>
				setJson(database, LANE_PAUSE_KEY, { until: pausedUntil, backoffMs }, Date.now())
		});
		const saved = getJson<{ until: number; backoffMs: number }>(database, LANE_PAUSE_KEY);
		if (saved) lane.restorePause(saved.until, saved.backoffMs);
		const client = new LichessClient(lane);
		const outbox = new OutboxRunner(database);
		outbox.register(CF_PURGE_KIND, cfPurgeHandler());
		registerParticipationHandlers(outbox, client);
		const scheduler = new Scheduler({
			db: database,
			jobs: REGISTERED_JOBS,
			context: { db: database, client, lane, tokens, config },
			outbox,
			now: options.now,
			tickMs: config.tickMs
		});
		scheduler.start();
		return {
			scheduler,
			lane,
			client,
			tokens,
			outbox,
			async stop() {
				await scheduler.stop();
				lane.close();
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
 * the health view says `sync: not running (lock held)`. A missing User-Agent still throws.
 */
export function startSync(env: NodeJS.ProcessEnv = process.env): boolean {
	const config = readSyncConfig(env);
	if (!config.enabled) {
		setSyncRuntimeState('disabled');
		return false;
	}
	if (current) return true;
	const key = env.ORGANIZER_TOKEN_KEY ? parseTokenKey(env.ORGANIZER_TOKEN_KEY) : undefined;
	const database = openDb();
	try {
		current = createSyncRuntime(database, config, {
			tokens: key ? new EnvKeyOrganizerTokenProvider(database, key) : undefined
		});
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

/** The running engine of this process (its lane, client and token provider), if there is one. */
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
