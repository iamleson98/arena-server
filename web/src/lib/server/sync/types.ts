import type { Db } from '../db/connection.ts';

export interface SyncConfig {
	enabled: boolean;
	lockPath: string;
	tickMs: number;
}

export interface JobContext {
	db: Db;
	config: SyncConfig;
	now: () => number;
	/** Aborts on shutdown or when the job's time budget is spent. */
	signal: AbortSignal;
}

export interface JobResult {
	items: number;
	failedItems?: number;
	/** Nothing to do this time: no `sync_run` row is kept and no success is recorded. */
	skipped?: boolean;
	/** Stopped early (yielded); work resumes next run. Recorded, but not as a success. */
	partial?: boolean;
	/** Time the run spent paused by arena's `429` (`sync_run.paused_ms`). */
	pausedMs?: number;
	/** Overrides `start + cadence` for the next run. */
	nextRunAt?: number;
}

export interface JobDefinition {
	name: string;
	cadenceMs: number;
	/**
	 * An idle run (`skipped`) is a healthy check for these jobs (nothing running, nothing to
	 * export): staleness counts it, `lastSuccessAt` never does.
	 */
	onDemand?: boolean;
	/** Hard stop for a hung job (default 10 minutes). */
	budgetMs?: number;
	/** Cap of the retry delay after repeated failures (default: the larger of cadence and 15 min). */
	maxBackoffMs?: number;
	run(context: JobContext): Promise<JobResult>;
}
