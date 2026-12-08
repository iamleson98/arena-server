import { asc, desc, eq } from 'drizzle-orm';
import { db as defaultDb, type Db } from '../db/index.ts';
import { syncJob, syncRun } from '../db/schema.ts';
import type { OrganizerTokenStatus } from '../lichess/token.ts';
import { REGISTERED_JOBS } from './jobs/index.ts';
import { gamesBacklog } from './jobs/tournamentGames.ts';
import {
	BLOCKED_PREFIX,
	RECOMPUTE_TOURNAMENT_PREFIX,
	type BlockedFinalize,
	type FinalizeState
} from './jobs/tournamentFinalize.ts';
import { RECOMPUTE_FLAG_PREFIX } from './jobs/userProfiles.ts';
import { OUTBOX_UNHANDLED_KEY } from './outbox.ts';
import { getJson, listState } from './state.ts';
import { syncRuntimeStatus, type SyncRuntimeStatus } from './status.ts';

/** The banner turns stale at three times the job's cadence (docs/ARCHITECTURE.md §4). */
export const STALE_FACTOR = 3;

export const lastSuccessKey = (job: string) => `last_success:${job}`;
export const lastCheckKey = (job: string) => `last_check:${job}`;
export const lastErrorKey = (job: string) => `last_error:${job}`;
export const LANE_PAUSE_KEY = 'lane_paused';
export const ORGANIZER_TOKEN_KEY = 'organizer_token_status';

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
	/** Epoch ms until which the lane is paused after a 429, null when it is not. */
	lanePausedUntil: number | null;
	organizerToken: OrganizerTokenStatus | 'unknown';
	jobs: JobHealth[];
	/** Age of the oldest tournament Lichess finished that has no authoritative results yet. */
	oldestUnfinalizedAgeMs: number | null;
	blockedFinalizations: ({ tournamentId: string } & BlockedFinalize)[];
	failingFinalizations: { tournamentId: string; attempts: number; lastError: string | null }[];
	/** Finalised tournaments whose games export is not done. */
	gamesBacklog: number;
	/** Age of the oldest recompute flag nobody consumed yet. */
	oldestRecomputeAgeMs: number | null;
	outbox: { oldestPendingAgeMs: number | null; unhandledKinds: string[] };
}

const EMPTY: Omit<SyncHealth, 'available' | 'generatedAt' | 'sync'> = {
	lanePausedUntil: null,
	organizerToken: 'unknown',
	jobs: [],
	oldestUnfinalizedAgeMs: null,
	blockedFinalizations: [],
	failingFinalizations: [],
	gamesBacklog: 0,
	oldestRecomputeAgeMs: null,
	outbox: { oldestPendingAgeMs: null, unhandledKinds: [] }
};

const age = (at: number | null | undefined, now: number) =>
	at === null || at === undefined ? null : Math.max(0, now - at);

/** Lag, last error, backlog and pauses, read from the database. Never throws. */
export function getSyncHealth(options: { db?: Db; now?: number } = {}): SyncHealth {
	const now = options.now ?? Date.now();
	const sync = syncRuntimeStatus();
	try {
		const database = options.db ?? defaultDb();
		const pause = getJson<{ until: number }>(database, LANE_PAUSE_KEY);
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
		const unfinalized = database.$client
			.prepare(
				`SELECT MIN(t.finished_at) AS at FROM tournament t WHERE t.status = 'finished'
				 AND NOT EXISTS (SELECT 1 FROM tournament_result r WHERE r.tournament_id = t.id AND r.final = 1)`
			)
			.get() as { at: number | null };
		const outboxOldest = database.$client
			.prepare("SELECT MIN(created_at) AS at FROM outbox WHERE status = 'pending'")
			.get() as { at: number | null };
		const recomputes = [
			...listState(database, RECOMPUTE_TOURNAMENT_PREFIX),
			...listState(database, RECOMPUTE_FLAG_PREFIX)
		].map((row) => (JSON.parse(row.value) as { at: number }).at);
		return {
			available: true,
			generatedAt: now,
			sync,
			lanePausedUntil: pause && pause.until > now ? pause.until : null,
			organizerToken:
				getJson<{ status: OrganizerTokenStatus }>(database, ORGANIZER_TOKEN_KEY)?.status ??
				'unknown',
			jobs,
			oldestUnfinalizedAgeMs: age(unfinalized.at, now),
			blockedFinalizations: listState(database, BLOCKED_PREFIX).map((row) => ({
				tournamentId: row.key.slice(BLOCKED_PREFIX.length),
				...(JSON.parse(row.value) as BlockedFinalize)
			})),
			failingFinalizations: listState(database, 'finalize:')
				.map((row) => ({
					id: row.key.slice('finalize:'.length),
					state: JSON.parse(row.value) as FinalizeState
				}))
				.filter(({ state }) => (state.attempts ?? 0) > 0)
				.map(({ id, state }) => ({
					tournamentId: id,
					attempts: state.attempts,
					lastError: state.lastError ?? null
				})),
			gamesBacklog: gamesBacklog(database).length,
			oldestRecomputeAgeMs: age(recomputes.length > 0 ? Math.min(...recomputes) : null, now),
			outbox: {
				oldestPendingAgeMs: age(outboxOldest.at, now),
				unhandledKinds: getJson<string[]>(database, OUTBOX_UNHANDLED_KEY) ?? []
			}
		};
	} catch {
		return { ...EMPTY, available: false, generatedAt: now, sync };
	}
}
