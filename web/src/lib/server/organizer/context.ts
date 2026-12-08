import { db } from '../db/index.ts';
import { runningSync } from '../sync/runtime.ts';
import type { OrganizerContext } from './engine.ts';

export type OrganizerContextResult =
	{ ok: true; ctx: OrganizerContext } | { ok: false; error: 'sync_not_running' };

/**
 * The organizer's context for a route action: the running sync engine's one client (so every
 * Lichess call goes through the single request lane and its pause) and token provider, the
 * process database and the server clock. When the engine is not running in this process (disabled,
 * or another instance holds the lock) there is no lane to use: the caller says so, and nothing is
 * sent to Lichess from the route.
 */
export function organizerContext(now: () => number = Date.now): OrganizerContextResult {
	const runtime = runningSync();
	if (!runtime) return { ok: false, error: 'sync_not_running' };
	return {
		ok: true,
		ctx: { db: db(), client: runtime.client, tokens: runtime.tokens, now }
	};
}
