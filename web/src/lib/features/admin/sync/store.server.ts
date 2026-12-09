import { and, eq, gt } from 'drizzle-orm';
import type { ArenaClient } from '#lib/server/arena/client.js';
import { ArenaConfigError, ArenaError } from '#lib/server/arena/errors.js';
import type { Db } from '#lib/server/db/connection.js';
import { syncJob } from '#lib/server/db/schema.js';
import { audit } from '#lib/server/standings/audit.js';
import {
	feedFenceBroken,
	reanchorFeed,
	ReanchorError,
	type ReanchorResult
} from '#lib/server/sync/reanchor.js';

/**
 * Makes an enabled job due now: the scheduler of whichever process holds the sync lock picks it
 * up at its next tick. A compare-and-set on "enabled and not already due", audited in the same
 * transaction, so a second click changes nothing.
 */
export function runJobNow(db: Db, actor: string, name: string, now: number): boolean {
	return db.transaction((tx) => {
		const result = tx
			.update(syncJob)
			.set({ nextRunAt: now })
			.where(
				and(eq(syncJob.name, name), eq(syncJob.enabled, true), gt(syncJob.nextRunAt, now))
			)
			.run();
		if (result.changes === 0) return false;
		audit(tx, { at: now, actor, action: 'sync.run_now', target: name, payload: {} });
		return true;
	});
}

export type ReanchorOutcome =
	| { ok: true; result: ReanchorResult }
	| { ok: false; reason: 'not-broken' }
	| { ok: false; reason: 'failed'; message: string };

/**
 * The admin's "re-anchor the feed" (RUNBOOK "arena restored"): allowed only while the feed is
 * stopped by its fence, so a misconfigured arena that answers 404 for everything cannot be used
 * to drop the mirror by accident. `reanchorFeed` audits it in its own transaction. An arena or
 * config failure changes nothing and comes back as `failed` with a message that names no secret.
 */
export async function reanchorFeedNow(
	db: Db,
	client: () => ArenaClient,
	actor: string,
	now: number,
	signal?: AbortSignal
): Promise<ReanchorOutcome> {
	if (!feedFenceBroken(db)) return { ok: false, reason: 'not-broken' };
	try {
		return { ok: true, result: await reanchorFeed(db, client(), actor, now, { signal }) };
	} catch (error) {
		if (
			error instanceof ArenaError ||
			error instanceof ArenaConfigError ||
			error instanceof ReanchorError
		) {
			return { ok: false, reason: 'failed', message: error.message };
		}
		throw error;
	}
}
