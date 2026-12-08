import { asc, inArray } from 'drizzle-orm';
import { requireAdmin } from '#lib/server/auth/roles.js';
import { db } from '#lib/server/db/index.js';
import { outbox } from '#lib/server/db/schema.js';
import { adminSyncDashboard } from '#lib/server/portal/index.js';
import type { PageServerLoad } from './$types';

export const prerender = false;

const ERROR_MAX = 300;
const OUTBOX_SHOWN = 50;

export const load: PageServerLoad = (event) => {
	requireAdmin(event, { stepUp: false });
	const now = Date.now();
	const model = adminSyncDashboard(db(), now);
	// the queue without its payload: what, how often, why it waits
	const queue = db()
		.select({
			id: outbox.id,
			kind: outbox.kind,
			status: outbox.status,
			attempts: outbox.attempts,
			nextAttemptAt: outbox.nextAttemptAt,
			lastError: outbox.lastError,
			createdAt: outbox.createdAt
		})
		.from(outbox)
		.where(inArray(outbox.status, ['pending', 'failed']))
		.orderBy(asc(outbox.createdAt))
		.limit(OUTBOX_SHOWN)
		.all()
		.map((row) => ({ ...row, lastError: row.lastError?.slice(0, ERROR_MAX) ?? null }));
	return { ...model, queue };
};
