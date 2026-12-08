import { finishGoogleSignup } from '#lib/features/auth/actions.server.js';
import type { Actions } from './$types';

// Anonymous HTML: the pending Google sign-up cookie is read by the action only, never by a load,
// so the page stays the same for everyone.
export const actions: Actions = { default: finishGoogleSignup };
