import { fail, redirect } from '@sveltejs/kit';
import { suiParseFormData } from '#lib/sui/form/kit.js';
import { stepUpCodeSchema } from '#lib/schemas/admin-stepup.js';
import { requireAdmin } from '#lib/server/auth/roles.js';
import { db } from '#lib/server/db/index.js';
import { attemptStepUp } from '#lib/server/auth/stepup/http.js';
import { adminPageLang } from '#lib/server/auth/stepup/page.js';
import { ENROL_PATH, stepUpLanding } from '#lib/server/auth/stepup/redirect.js';
import { getTotp } from '#lib/server/auth/stepup/store.js';
import type { Actions, PageServerLoad } from './$types';

// The step-up page: a 6-digit code earns a rotated session with a fresh step-up. Always dynamic.
export const prerender = false;

export const load: PageServerLoad = (event) => {
	const user = requireAdmin(event, { stepUp: false });
	const lang = adminPageLang(event.url);
	const returnTo = stepUpLanding(event.url.searchParams.get('returnTo'));
	if (!getTotp(db(), user.lichessId)) {
		redirect(
			303,
			`${ENROL_PATH}?${new URLSearchParams({ returnTo, ...(lang === 'vi' ? {} : { lang }) })}`
		);
	}
	return { lang, returnTo };
};

export const actions: Actions = {
	default: async (event) => {
		const form = await event.request.formData();
		const parsed = suiParseFormData(stepUpCodeSchema('invalid'), form);
		if (!parsed.ok) {
			return fail(400, {
				code: 'invalid_code' as const,
				retryAfterSeconds: null,
				permanent: false
			});
		}
		const outcome = attemptStepUp(event, {
			code: parsed.data.code.replace(' ', ''),
			returnTo: form.get('returnTo')
		});
		if (outcome.ok) redirect(303, outcome.location);
		if (outcome.retryAfterSeconds !== undefined) {
			event.setHeaders({ 'retry-after': String(outcome.retryAfterSeconds) });
		}
		return fail(outcome.status, {
			code: outcome.code,
			retryAfterSeconds: outcome.retryAfterSeconds ?? null,
			permanent: outcome.permanent ?? false
		});
	}
};
