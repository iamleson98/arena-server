import { and, asc, eq, lte } from 'drizzle-orm';
import type { Db } from '../db/connection.ts';
import { outbox } from '../db/schema.ts';
import { setJson, type Conn } from './state.ts';

export type OutboxHandler = (payload: Record<string, unknown>) => Promise<void>;

export interface OutboxMessage {
	kind: string;
	payload: Record<string, unknown>;
	dedupeKey: string;
}

/** `sync_state` key listing the pending kinds nobody handles (read by the health view). */
export const OUTBOX_UNHANDLED_KEY = 'outbox_unhandled';
const HANDLER_TIMEOUT_MS = 30_000;
const MAX_ATTEMPTS = 8;
const BACKOFF_BASE_MS = 30_000;
const BACKOFF_CAP_MS = 3_600_000;
const LEASE_MS = 120_000;

/**
 * Enqueues a side effect; call it inside the transaction of the transition that causes it.
 * Returns false when the dedupe key already exists (the effect is queued or done).
 */
export function enqueueOutbox(conn: Conn, message: OutboxMessage, now: number): boolean {
	const result = conn
		.insert(outbox)
		.values({
			id: crypto.randomUUID(),
			kind: message.kind,
			payload: message.payload,
			dedupeKey: message.dedupeKey,
			nextAttemptAt: now,
			createdAt: now
		})
		.onConflictDoNothing({ target: outbox.dedupeKey })
		.run();
	return result.changes === 1;
}

function withTimeout(work: Promise<void>, ms: number, kind: string): Promise<void> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timeout = new Promise<never>((_, reject) => {
		timer = setTimeout(() => reject(new Error(`outbox handler "${kind}" timed out`)), ms);
	});
	return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
}

/** Processes pending outbox rows by kind; retries with backoff; a row with no handler waits. */
export class OutboxRunner {
	readonly #db: Db;
	readonly #handlers = new Map<string, OutboxHandler>();
	#running = false;

	constructor(db: Db) {
		this.#db = db;
	}

	register(kind: string, handler: OutboxHandler): void {
		this.#handlers.set(kind, handler);
	}

	/** One pass over the due rows; a pass already in progress makes this a no-op. */
	async runDue(now: number, limit = 20): Promise<number> {
		if (this.#running) return 0;
		this.#running = true;
		let processed = 0;
		try {
			const due = this.#db
				.select()
				.from(outbox)
				.where(and(eq(outbox.status, 'pending'), lte(outbox.nextAttemptAt, now)))
				.orderBy(asc(outbox.nextAttemptAt))
				.limit(limit)
				.all();
			for (const row of due) {
				const handler = this.#handlers.get(row.kind);
				if (!handler) continue;
				const claimed = this.#db
					.update(outbox)
					.set({ attempts: row.attempts + 1, nextAttemptAt: now + LEASE_MS })
					.where(
						and(
							eq(outbox.id, row.id),
							eq(outbox.status, 'pending'),
							eq(outbox.attempts, row.attempts)
						)
					)
					.run();
				if (claimed.changes !== 1) continue;
				const attempts = row.attempts + 1;
				try {
					await withTimeout(handler(row.payload), HANDLER_TIMEOUT_MS, row.kind);
					this.#db
						.update(outbox)
						.set({ status: 'done', processedAt: now, lastError: null })
						.where(eq(outbox.id, row.id))
						.run();
				} catch (error) {
					const message = error instanceof Error ? error.message : String(error);
					this.#db
						.update(outbox)
						.set(
							attempts >= MAX_ATTEMPTS
								? {
										status: 'failed',
										lastError: message.slice(0, 500),
										processedAt: now
									}
								: {
										lastError: message.slice(0, 500),
										nextAttemptAt:
											now +
											Math.min(
												BACKOFF_CAP_MS,
												BACKOFF_BASE_MS * 2 ** (attempts - 1)
											)
									}
						)
						.where(eq(outbox.id, row.id))
						.run();
				}
				processed++;
			}
			// Rows whose kind has no handler wait forever otherwise: surface them to the health view.
			const kinds = this.#db
				.selectDistinct({ kind: outbox.kind })
				.from(outbox)
				.where(eq(outbox.status, 'pending'))
				.all()
				.map((row) => row.kind)
				.filter((kind) => !this.#handlers.has(kind))
				.sort();
			setJson(this.#db, OUTBOX_UNHANDLED_KEY, kinds, now);
		} finally {
			this.#running = false;
		}
		return processed;
	}
}
