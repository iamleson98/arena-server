import { confirmGuardian } from '#lib/features/auth/actions.server.js';
import type { Actions } from './$types';

// Anonymous HTML: the emailed link's token is in the fragment, read by the page and posted.
export const actions: Actions = { default: confirmGuardian };
