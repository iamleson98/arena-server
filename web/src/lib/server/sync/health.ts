import { asc, desc, eq } from 'drizzle-orm';
import { db as defaultDb, type Db } from '../db/index.ts';
import { syncJob, syncRun } from '../db/schema.ts';
import { REGISTERED_JOBS } from './jobs.ts';
import { OUTBOX_UNHANDLED_KEY } from './outbox.ts';
import { getJson } from './state.ts';
import { syncRuntimeStatus, type SyncRuntimeStatus } from './status.ts';

/** The banner turns stale at three times the job's cadence (docs/portal/ARCHITECTURE.md §4). */
export const STALE_FACTOR = 3;

export const lastSuccessKey = (job: string) => `last_success:${job}`;
export const lastCheckKey = (job: string) => `last_check:${job}`;
export const lastErrorKey = (job: string) => `last_error:${job}`;

export function isStale(lastSuccessAt: number | null, cadenceMs: number, now: number): boolean {
	return lastSuccessAt === null || now - lastSuccessAt > STALE_FACTOR * cadenceMs;
}

/** Jobs whose idle check counts as healthy; derived from what the scheduler really runs. */
const onDemandJobs = () =>
	new Set(REGISTERED_JOBS.filter((job) => job.onDemand).map((job) => job.name));

export interface JobHealth {
	name: string;
	cadenceMs: number;
	enabled: boolean;
	nextRunAt: number;
	/** Last run that did real work and finished; skipped and partial runs never count. */
	lastSuccessAt: number | null;
	/** Last time the job looked (including a skipped or partial run). */
	lastCheckAt: number | null;
	/** `now - lastSuccessAt`, null before the first success. */
	lagMs: number | null;
	/** Stale at 3x cadence; for on-demand jobs an idle check counts as healthy. */
	stale: boolean;
	lastError: { at: number; message: string } | null;
	lastRunStatus: string | null;
}

export interface SyncHealth {
	available: boolean;
	generatedAt: number;
	/** This process: running, disabled or `sync: not running (lock held)`. */
	sync: SyncRuntimeStatus;
	jobs: JobHealth[];
	outbox: { oldestPendingAgeMs: number | null; unhandledKinds: string[] };
}

const EMPTY: Omit<SyncHealth, 'available' | 'generatedAt' | 'sync'> = {
	jobs: [],
	outbox: { oldestPendingAgeMs: null, unhandledKinds: [] }
};

const age = (at: number | null | undefined, now: number) =>
	at === null || at === undefined ? null : Math.max(0, now - at);

/** Lag, last error and the outbox backlog, read from the database. Never throws. */
export function getSyncHealth(options: { db?: Db; now?: number } = {}): SyncHealth {
	const now = options.now ?? Date.now();
	const sync = syncRuntimeStatus();
	try {
		const database = options.db ?? defaultDb();
		const onDemand = onDemandJobs();
		const jobs = database
			.select()
			.from(syncJob)
			.orderBy(asc(syncJob.name))
			.all()
			.map((job): JobHealth => {
				const lastSuccessAt = getJson<number>(database, lastSuccessKey(job.name)) ?? null;
				const lastCheckAt = getJson<number>(database, lastCheckKey(job.name)) ?? null;
				const lastRun = database
					.select({ status: syncRun.status })
					.from(syncRun)
					.where(eq(syncRun.jobName, job.name))
					.orderBy(desc(syncRun.startedAt))
					.limit(1)
					.get();
				const reference = onDemand.has(job.name)
					? Math.max(lastSuccessAt ?? 0, lastCheckAt ?? 0) || null
					: lastSuccessAt;
				return {
					name: job.name,
					cadenceMs: job.cadenceMs,
					enabled: job.enabled,
					nextRunAt: job.nextRunAt,
					lastSuccessAt,
					lastCheckAt,
					lagMs: lastSuccessAt === null ? null : now - lastSuccessAt,
					stale: isStale(reference, job.cadenceMs, now),
					lastError:
						getJson<{ at: number; message: string }>(
							database,
							lastErrorKey(job.name)
						) ?? null,
					lastRunStatus: lastRun?.status ?? null
				};
			});
		const outboxOldest = database.$client
			.prepare("SELECT MIN(created_at) AS at FROM outbox WHERE status = 'pending'")
			.get() as { at: number | null };
		return {
			available: true,
			generatedAt: now,
			sync,
			jobs,
			outbox: {
				oldestPendingAgeMs: age(outboxOldest.at, now),
				unhandledKinds: getJson<string[]>(database, OUTBOX_UNHANDLED_KEY) ?? []
			}
		};
	} catch {
		return { ...EMPTY, available: false, generatedAt: now, sync };
	}
}
