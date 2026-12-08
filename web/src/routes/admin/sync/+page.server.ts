import { fail } from '@sveltejs/kit';
import { asc, inArray } from 'drizzle-orm';
import { readReason } from '#lib/features/admin/audit.server.js';
import { translate } from '#lib/i18n/index.js';
import { requireAdmin } from '#lib/server/auth/roles.js';
import { requireFreshCode } from '#lib/server/auth/stepup/http.js';
import { adminPageLang } from '#lib/server/auth/stepup/page.js';
import type { Db } from '#lib/server/db/connection.js';
import { db } from '#lib/server/db/index.js';
import { outbox } from '#lib/server/db/schema.js';
import { adminSyncDashboard } from '#lib/server/portal/index.js';
import { audit } from '#lib/server/standings/audit.js';
import { acceptBlockedFinalize, requestResync } from '#lib/server/sync/index.js';
import type { Actions, PageServerLoad } from './$types';

export const prerender = false;

const ERROR_MAX = 300;
const OUTBOX_SHOWN = 50;

export const load: PageServerLoad = (event) => {
	requireAdmin(event, { stepUp: false });
	const now = Date.now();
	const model = adminSyncDashboard(db(), now);
	// the queue without its payload (a team message is free text): what, how often, why it waits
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

const tournamentOf = (form: FormData): string => {
	const raw = form.get('tournamentId');
	return typeof raw === 'string' ? raw.slice(0, 64) : '';
};

export const actions: Actions = {
	// Marks a finished tournament for a fresh fetch at the next sync pass (it never calls Lichess).
	resync: async (event) => {
		const user = requireAdmin(event, { stepUp: true });
		const lang = adminPageLang(event.url);
		const tournamentId = tournamentOf(await event.request.formData());
		const now = Date.now();
		const queued = db().transaction((tx) => {
			if (!requestResync(tx, tournamentId, now)) return false;
			audit(tx, {
				at: now,
				actor: user.lichessId,
				action: 'sync.resync',
				target: tournamentId,
				payload: {}
			});
			return true;
		});
		if (!queued) return fail(400, { message: translate(lang, 'admin.sync.err.notFinished') });
		return { ok: true };
	},

	// Takes the count Lichess gave as the final one for a blocked tournament; the reason is audited and
	// the authenticator code (`stepUpCode`) is checked and spent.
	accept: async (event) => {
		const user = requireAdmin(event, { stepUp: true });
		const lang = adminPageLang(event.url);
		const form = await event.request.formData();
		const reason = readReason(form);
		if (reason === '') {
			const message = translate(lang, 'admin.ui.reasonRequired');
			return fail(400, { message, errors: { '': [message] } });
		}
		// taking Lichess's short count as final decides a prize-deciding result: a fresh code too
		requireFreshCode(event, form, 'sync.accept_blocked');
		const tournamentId = tournamentOf(form);
		const now = Date.now();
		const accepted = db().transaction((tx) => {
			// a savepoint inside this transaction: the acceptance and its audit row commit together
			if (!acceptBlockedFinalize(tx as unknown as Db, tournamentId, now)) return false;
			audit(tx, {
				at: now,
				actor: user.lichessId,
				action: 'sync.accept_blocked',
				target: tournamentId,
				payload: { reason }
			});
			return true;
		});
		if (!accepted) {
			const message = translate(lang, 'admin.sync.err.notBlocked');
			return fail(400, { message, errors: { '': [message] } });
		}
		return { ok: true };
	}
};
