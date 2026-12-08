import { leave } from '#lib/features/account/actions.server.js';
import {
	changeEmail,
	changePassword,
	reauth,
	resendGuardian,
	unlinkGoogleAccount
} from '#lib/features/auth/actions.server.js';
import { googleEnabled } from '#lib/server/auth/index.js';
import type { Actions, PageServerLoad } from './$types';

// The page itself is anonymous HTML; the player's own data comes from `/api/me/participation`
// and `/api/me/account` after load.
export const load: PageServerLoad = () => ({ googleEnabled: googleEnabled() });
export const actions: Actions = {
	leave,
	changeEmail,
	changePassword,
	reauth,
	unlinkGoogle: unlinkGoogleAccount,
	resendGuardian
};
