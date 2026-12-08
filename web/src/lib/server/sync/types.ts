import type { Db } from '../db/connection.ts';
import type { LichessClient } from '../lichess/client.ts';
import type { Lane } from '../lichess/lane.ts';
import type { OrganizerTokenProvider } from '../lichess/token.ts';

export interface SyncConfig {
	enabled: boolean;
	userAgent: string;
	baseUrl: string;
	/** Team used when no non-final season names one. */
	teamId?: string;
	lockPath: string;
	/** Allow an `http:` Lichess base URL: tests only. */
	allowInsecureBaseUrl: boolean;
	tickMs: number;
	minGapMs: number;
}

export interface JobContext {
	db: Db;
	client: LichessClient;
	lane: Lane;
	tokens: OrganizerTokenProvider;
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
