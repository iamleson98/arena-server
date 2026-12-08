import { requireAdmin } from '#lib/server/auth/roles.js';
import { adminPageLang } from '#lib/server/auth/stepup/page.js';
import { getTotp } from '#lib/server/auth/stepup/store.js';
import { db } from '#lib/server/db/index.js';
import type { Actions, PageServerLoad } from './$types';

// A self-test for the second factor: shows whether the step-up is active and lets an admin
// prove that a mutation goes through (or asks for a code) before relying on it. It changes
// nothing, and it is the page the step-up end-to-end tests drive. Always dynamic.
export const prerender = false;

export const load: PageServerLoad = (event) => {
	const user = requireAdmin(event, { stepUp: false });
	return {
		lang: adminPageLang(event.url),
		enrolled: getTotp(db(), user.lichessId) !== undefined,
		verifiedUntil: event.locals.session?.adminVerifiedUntil ?? null
	};
};

export const actions: Actions = {
	/** Needs a fresh step-up like every admin mutation; answers when it is. */
	check: (event) => {
		requireAdmin(event, { stepUp: true });
		return {
			checked: true as const,
			verifiedUntil: event.locals.session?.adminVerifiedUntil ?? null
		};
	}
};
