import { and, asc, eq, gt, lte } from 'drizzle-orm';
import type { Db } from '../db/connection.ts';
import { syncJob, syncRun } from '../db/schema.ts';
import { logger } from '../http/logger.ts';
import { isLichessError } from '../lichess/errors.ts';
import { lastCheckKey, lastErrorKey, lastSuccessKey } from './health.ts';
import type { OutboxRunner } from './outbox.ts';
import { deleteState, getJson, setJson, setState } from './state.ts';
import type { JobContext, JobDefinition } from './types.ts';

const DEFAULT_BUDGET_MS = 600_000;
const MIN_FAILURE_BACKOFF_MS = 900_000;
const MAX_BACKOFF_STEPS = 5;
const failureKey = (job: string) => `failures:${job}`;

/** The furthest `next_run_at` a job can legitimately have; beyond it the clock jumped back. */
export const horizonMs = (job: JobDefinition): number =>
	Math.max(job.cadenceMs, job.maxBackoffMs ?? Math.max(job.cadenceMs, MIN_FAILURE_BACKOFF_MS));

export interface SchedulerOptions {
	db: Db;
	jobs: readonly JobDefinition[];
	/** Everything a job needs except the clock and the per-run signal. */
	context: Omit<JobContext, 'now' | 'signal'>;
	outbox?: OutboxRunner;
	now?: () => number;
	tickMs?: number;
}

/**
 * One tick per second compares `now()` with each persisted `next_run_at` (D-20): no job deadline
 * is a timer. A due job is claimed with a compare-and-set UPDATE, so a deadline that was jumped
 * over (clock jump, restart) fires exactly once.
 */
export class Scheduler {
	readonly #options: SchedulerOptions;
	readonly #jobs: Map<string, JobDefinition>;
	readonly #now: () => number;
	readonly #running = new Map<string, Promise<void>>();
	readonly #shutdown = new AbortController();
	#interval: ReturnType<typeof setInterval> | undefined;
	#outboxRun: Promise<unknown> | undefined;

	constructor(options: SchedulerOptions) {
		this.#options = options;
		this.#jobs = new Map(options.jobs.map((job) => [job.name, job]));
		this.#now = options.now ?? Date.now;
	}

	/** Registers the jobs, closes runs a crashed process left open and starts the tick. */
	start(): void {
		const now = this.#now();
		const { db } = this.#options;
		db.transaction((tx) => {
			for (const job of this.#jobs.values()) {
				tx.insert(syncJob)
					.values({ name: job.name, cadenceMs: job.cadenceMs, nextRunAt: now })
					.onConflictDoUpdate({ target: syncJob.name, set: { cadenceMs: job.cadenceMs } })
					.run();
			}
			tx.update(syncRun)
				.set({ status: 'failed', error: 'interrupted', finishedAt: now })
				.where(eq(syncRun.status, 'running'))
				.run();
		});
		this.#interval = setInterval(() => {
			try {
				void this.tick();
			} catch (error) {
				logger.error(
					{ err: error instanceof Error ? error.message : String(error) },
					'sync tick failed'
				);
			}
		}, this.#options.tickMs ?? 1000);
	}

	/** One scheduler pass: claims every due job and launches it; never awaits a job. */
	tick(): Promise<void> {
		if (this.#shutdown.signal.aborted) return Promise.resolve();
		const now = this.#now();
		const { db } = this.#options;
		// A backward clock jump leaves deadlines far in the future: clamp them to due.
		for (const job of this.#jobs.values()) {
			db.update(syncJob)
				.set({ nextRunAt: now })
				.where(and(eq(syncJob.name, job.name), gt(syncJob.nextRunAt, now + horizonMs(job))))
				.run();
		}
		const due = db
			.select()
			.from(syncJob)
			.where(and(eq(syncJob.enabled, true), lte(syncJob.nextRunAt, now)))
			.orderBy(asc(syncJob.nextRunAt))
			.all();
		for (const row of due) {
			const job = this.#jobs.get(row.name);
			if (!job || this.#running.has(job.name)) continue;
			const claimed = db
				.update(syncJob)
				.set({ nextRunAt: now + job.cadenceMs })
				.where(and(eq(syncJob.name, job.name), lte(syncJob.nextRunAt, now)))
				.run();
			if (claimed.changes !== 1) continue;
			const run = this.#runJob(job, now)
				.catch((error: unknown) => {
					// A failing bookkeeping write must never become an unhandled rejection.
					logger.error(
						{
							job: job.name,
							err: error instanceof Error ? error.message : String(error)
						},
						'sync job bookkeeping failed'
					);
				})
				.finally(() => this.#running.delete(job.name));
			this.#running.set(job.name, run);
		}
		const outbox = this.#options.outbox;
		if (outbox && !this.#outboxRun) {
			this.#outboxRun = outbox
				.runDue(now)
				.catch(() => undefined)
				.finally(() => (this.#outboxRun = undefined));
		}
		return Promise.resolve();
	}

	/** Resolves when every job and outbox pass launched so far has finished. */
	async settled(): Promise<void> {
		await Promise.allSettled([...this.#running.values(), this.#outboxRun]);
	}

	/** Stops the tick, aborts jobs (streams stop at the last committed batch) and waits for them. */
	async stop(): Promise<void> {
		clearInterval(this.#interval);
		this.#interval = undefined;
		this.#shutdown.abort();
		await this.settled();
	}

	async #runJob(job: JobDefinition, startedAt: number): Promise<void> {
		const { db } = this.#options;
		const runId = crypto.randomUUID();
		db.insert(syncRun)
			.values({ id: runId, jobName: job.name, startedAt, status: 'running' })
			.run();
		const controller = new AbortController();
		const abort = () => controller.abort();
		this.#shutdown.signal.addEventListener('abort', abort, { once: true });
		let budgetExpired = false;
		const budget = setTimeout(() => {
			budgetExpired = true;
			controller.abort();
		}, job.budgetMs ?? DEFAULT_BUDGET_MS);
		try {
			const result = await job.run({
				...this.#options.context,
				now: this.#now,
				signal: controller.signal
			});
			const finishedAt = this.#now();
			db.transaction((tx) => {
				if (result.skipped) tx.delete(syncRun).where(eq(syncRun.id, runId)).run();
				else {
					tx.update(syncRun)
						.set({
							status: 'ok',
							finishedAt,
							durationMs: finishedAt - startedAt,
							items: result.items,
							failedItems: result.failedItems ?? 0
						})
						.where(eq(syncRun.id, runId))
						.run();
				}
				// A skipped or partial run is a check, never a success.
				const success = !result.skipped && !result.partial;
				setState(
					tx,
					success ? lastSuccessKey(job.name) : lastCheckKey(job.name),
					JSON.stringify(finishedAt),
					finishedAt
				);
				if (success)
					setState(tx, lastCheckKey(job.name), JSON.stringify(finishedAt), finishedAt);
				deleteState(tx, failureKey(job.name));
				tx.update(syncJob)
					.set({ nextRunAt: result.nextRunAt ?? startedAt + job.cadenceMs })
					.where(eq(syncJob.name, job.name))
					.run();
			});
		} catch (error) {
			this.#recordFailure(job, runId, startedAt, error, budgetExpired);
		} finally {
			clearTimeout(budget);
			this.#shutdown.signal.removeEventListener('abort', abort);
		}
	}

	#recordFailure(
		job: JobDefinition,
		runId: string,
		startedAt: number,
		error: unknown,
		budgetExpired: boolean
	): void {
		const { db } = this.#options;
		const finishedAt = this.#now();
		const lichess = isLichessError(error) ? error : undefined;
		const shuttingDown = this.#shutdown.signal.aborted;
		const paused = lichess?.kind === 'paused' && lichess.pausedUntil !== undefined;
		const message = budgetExpired
			? 'time budget exceeded'
			: shuttingDown
				? 'shutdown'
				: (error instanceof Error ? error.message : String(error)).slice(0, 500);
		db.transaction((tx) => {
			tx.update(syncRun)
				.set({
					status: paused && !budgetExpired ? 'paused' : 'failed',
					finishedAt,
					durationMs: finishedAt - startedAt,
					error: message,
					pausedMs: paused
						? Math.max(0, (lichess?.pausedUntil ?? finishedAt) - finishedAt)
						: 0
				})
				.where(eq(syncRun.id, runId))
				.run();
			if (shuttingDown) {
				// Interrupted by shutdown, not a failure of the job: run again at the next boot.
				tx.update(syncJob)
					.set({ nextRunAt: startedAt })
					.where(eq(syncJob.name, job.name))
					.run();
				return;
			}
			setJson(tx, lastErrorKey(job.name), { at: finishedAt, message }, finishedAt);
			const streak = (getJson<number>(tx, failureKey(job.name)) ?? 0) + 1;
			setJson(tx, failureKey(job.name), streak, finishedAt);
			const backoff = Math.min(
				job.cadenceMs * 2 ** Math.min(streak, MAX_BACKOFF_STEPS),
				job.maxBackoffMs ?? Math.max(job.cadenceMs, MIN_FAILURE_BACKOFF_MS)
			);
			const nextRunAt = paused
				? Math.min(
						Math.max(lichess?.pausedUntil ?? 0, startedAt + job.cadenceMs),
						startedAt + horizonMs(job)
					)
				: startedAt + backoff;
			tx.update(syncJob).set({ nextRunAt }).where(eq(syncJob.name, job.name)).run();
		});
	}
}
