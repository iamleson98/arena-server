import { AUTH_FAILURES } from '#lib/server/auth/index.js';
import type { PageServerLoad } from './$types';

// The reason is picked from the fixed list; anything else is shown as a bad request.
export const load: PageServerLoad = ({ url }) => {
	const raw = url.searchParams.get('reason');
	return { reason: AUTH_FAILURES.find((reason) => reason === raw) ?? 'invalid_request' };
};
