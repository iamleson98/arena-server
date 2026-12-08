import { finishSignup, requestSignupLink } from '#lib/features/auth/actions.server.js';
import { googleEnabled } from '#lib/server/auth/index.js';
import type { Actions, PageServerLoad } from './$types';

// Anonymous HTML: the emailed link's token is in the fragment, read by the page and posted.
export const load: PageServerLoad = () => ({ googleEnabled: googleEnabled() });
export const actions: Actions = { request: requestSignupLink, finish: finishSignup };
