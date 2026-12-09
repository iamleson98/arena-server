import { fail } from '@sveltejs/kit';
import { asc, inArray } from 'drizzle-orm';
import { reanchorFeedNow, runJobNow } from '#lib/features/admin/sync/store.server.js';
import { translate } from '#lib/i18n/index.js';
import { arenaClient } from '#lib/server/arena/client.js';
import { requireAdmin } from '#lib/server/auth/roles.js';
import { adminPageLang } from '#lib/server/auth/stepup/page.js';
import { userActor } from '#lib/server/db/ids.js';
import { db } from '#lib/server/db/index.js';
import { outbox } from '#lib/server/db/schema.js';
import { adminSyncDashboard } from '#lib/server/portal/index.js';
import { feedFenceBroken } from '#lib/server/sync/reanchor.js';
import type { Actions, PageServerLoad } from './$types';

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
	return { ...model, queue, fenceBroken: feedFenceBroken(db()) };
};

export const actions: Actions = {
	runNow: async (event) => {
		const user = requireAdmin(event, { stepUp: true });
		const form = await event.request.formData();
		const job = String(form.get('job') ?? '').slice(0, 64);
		if (!runJobNow(db(), userActor(user.id), job, Date.now())) {
			return fail(400, {
				message: translate(adminPageLang(event.url), 'admin.sync.runNow.refused')
			});
		}
		return { ok: true, job };
	},
	reanchor: async (event) => {
		const user = requireAdmin(event, { stepUp: true });
		const lang = adminPageLang(event.url);
		const outcome = await reanchorFeedNow(
			db(),
			arenaClient,
			userActor(user.id),
			Date.now(),
			event.request.signal
		);
		if (!outcome.ok) {
			return outcome.reason === 'not-broken'
				? fail(409, { message: translate(lang, 'admin.sync.reanchor.refused') })
				: fail(502, {
						message: translate(lang, 'admin.sync.reanchor.failed', {
							error: outcome.message
						})
					});
		}
		const { from, to, droppedGames, remarked } = outcome.result;
		return { reanchor: { from, to, dropped: droppedGames.length, remarked } };
	}
};
