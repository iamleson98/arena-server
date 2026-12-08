import { fail, isHttpError } from '@sveltejs/kit';
import { readAuditFilters } from '#lib/features/admin/audit/format.js';
import { translate } from '#lib/i18n/index.js';
import { requireAdmin, stepUpRedirect } from '#lib/server/auth/index.js';
import { adminPageLang } from '#lib/server/auth/stepup/page.js';
import { db } from '#lib/server/db/index.js';
import { AUDIT_GENESIS } from '#lib/server/organizer/index.js';
import { adminAudit, verifyAuditChunk } from '#lib/server/portal/index.js';
import type { Actions, PageServerLoad } from './$types';

export const prerender = false;

// The audit log can hold reasons and names: reading it needs a fresh step-up (`'evidence'`).
export const load: PageServerLoad = (event) => {
	try {
		requireAdmin(event, { stepUp: true });
	} catch (error) {
		// only a missing step-up is sent to the verification page; a refusal stays a refusal
		if (isHttpError(error) && error.body.code === 'step_up_required') stepUpRedirect(event);
		throw error;
	}
	const filters = readAuditFilters(event.url.searchParams);
	const model = adminAudit(db(), filters);
	const actions = db()
		.$client.prepare('SELECT DISTINCT action FROM audit_log ORDER BY action LIMIT 200')
		.all() as { action: string }[];
	const last = db().$client.prepare('SELECT max(seq) AS seq FROM audit_log').get() as {
		seq: number | null;
	};
	return {
		...model,
		filters,
		actionNames: actions.map((row) => row.action),
		lastSeq: last.seq ?? 0
	};
};

export const actions: Actions = {
	// One bounded step of the hash-chain walk; the page calls it again from `next` until it ends.
	verify: async (event) => {
		requireAdmin(event, { stepUp: true });
		const lang = adminPageLang(event.url);
		const raw = Number.parseInt(
			String((await event.request.formData()).get('afterSeq') ?? '0'),
			10
		);
		const afterSeq = Number.isSafeInteger(raw) && raw > 0 ? raw : 0;
		let from = { afterSeq: 0, prevHash: AUDIT_GENESIS };
		if (afterSeq > 0) {
			const anchor = db()
				.$client.prepare('SELECT hash FROM audit_log WHERE seq = ?')
				.get(afterSeq) as { hash: string } | undefined;
			if (!anchor)
				return fail(400, { message: translate(lang, 'admin.audit.verify.err.anchor') });
			from = { afterSeq, prevHash: anchor.hash };
		}
		const step = verifyAuditChunk(db(), from);
		return {
			ok: true,
			checked: step.checked,
			nextAfterSeq: step.next?.afterSeq ?? null,
			bad: step.bad
		};
	}
};
