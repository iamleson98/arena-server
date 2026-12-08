import { fail, redirect } from '@sveltejs/kit';
import { suiParseFormData } from '#lib/sui/form/kit.js';
import { enrolCodeSchema, stepUpCodeSchema } from '#lib/schemas/admin-stepup.js';
import { requireAdmin } from '#lib/server/auth/roles.js';
import { db } from '#lib/server/db/index.js';
import {
	attemptBeginEnrol,
	attemptCompleteEnrol,
	type StepUpCode
} from '#lib/server/auth/stepup/http.js';
import { adminPageLang } from '#lib/server/auth/stepup/page.js';
import { stepUpLanding } from '#lib/server/auth/stepup/redirect.js';
import { getTotp } from '#lib/server/auth/stepup/store.js';
import type { Actions, PageServerLoad } from './$types';

// Enrolment of the admin's authenticator: needs the signed-in allow-listed admin AND the code
// the server operator issued with the CLI (a stolen session alone cannot enrol). Always dynamic.
export const prerender = false;

/** The name an authenticator app shows for the account. */
const ISSUER = 'Chess Arena';
const MAX_PENDING_CHARS = 512;

export const load: PageServerLoad = (event) => {
	const user = requireAdmin(event, { stepUp: false });
	return {
		lang: adminPageLang(event.url),
		returnTo: stepUpLanding(event.url.searchParams.get('returnTo')),
		enrolled: getTotp(db(), user.lichessId) !== undefined
	};
};

const failureData = (outcome: {
	code: StepUpCode;
	retryAfterSeconds?: number;
	permanent?: boolean;
}) => ({
	code: outcome.code,
	retryAfterSeconds: outcome.retryAfterSeconds ?? null,
	permanent: outcome.permanent ?? false
});

export const actions: Actions = {
	/** The CLI code in: the secret to add to the authenticator (shown once) comes out. */
	begin: async (event) => {
		const parsed = suiParseFormData(enrolCodeSchema('invalid'), await event.request.formData());
		if (!parsed.ok) {
			return fail(400, {
				phase: 'begin' as const,
				code: 'invalid_code' as const,
				retryAfterSeconds: null,
				permanent: false
			});
		}
		const outcome = attemptBeginEnrol(event, { code: parsed.data.code, issuer: ISSUER });
		if (!outcome.ok) {
			return fail(outcome.status, { phase: 'begin' as const, ...failureData(outcome) });
		}
		const { secretBase32, otpauthUri, pending } = outcome;
		return { started: { secretBase32, otpauthUri, pending } };
	},

	/** The first code from the authenticator in: the TOTP is stored and the admin is stepped up. */
	complete: async (event) => {
		const form = await event.request.formData();
		const pending = form.get('pending');
		if (typeof pending !== 'string' || pending.length > MAX_PENDING_CHARS) {
			return fail(400, {
				phase: 'complete' as const,
				code: 'invalid_code' as const,
				retryAfterSeconds: null,
				permanent: false,
				started: null
			});
		}
		// a malformed code simply fails like a wrong one, so the page keeps showing the secret
		const parsed = suiParseFormData(stepUpCodeSchema('invalid'), form);
		const outcome = attemptCompleteEnrol(event, {
			pending,
			code: parsed.ok ? parsed.data.code.replace(' ', '') : '',
			returnTo: form.get('returnTo'),
			issuer: ISSUER
		});
		if (outcome.ok) redirect(303, outcome.location);
		return fail(outcome.status, {
			phase: 'complete' as const,
			...failureData(outcome),
			started: outcome.started
				? {
						secretBase32: outcome.started.secretBase32,
						otpauthUri: outcome.started.otpauthUri,
						pending: outcome.started.pending
					}
				: null
		});
	}
};
