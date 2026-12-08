import { signin } from '#lib/features/auth/actions.server.js';
import { googleEnabled } from '#lib/server/auth/index.js';
import type { Actions, PageServerLoad } from './$types';

// Anonymous HTML, the same for everyone: who is signed in comes from `/api/me` after load.
export const load: PageServerLoad = () => ({ googleEnabled: googleEnabled() });
export const actions: Actions = { default: signin };
