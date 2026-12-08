import { requireAdmin } from '#lib/server/auth/roles.js';
import { adminPageLang } from '#lib/server/auth/stepup/page.js';
import type { LayoutServerLoad } from './$types';

// The console shell: who is signed in, the language (`?lang=`, Vietnamese by default) and until
// when the step-up counts. No evidence and no secrets here: this load runs for every admin page.
export const prerender = false;

export const load: LayoutServerLoad = (event) => {
	const user = requireAdmin(event, { stepUp: false });
	return {
		lang: adminPageLang(event.url),
		admin: { username: user.username, title: user.title },
		stepUpUntil: event.locals.session?.adminVerifiedUntil ?? null,
		serverNow: Date.now()
	};
};
