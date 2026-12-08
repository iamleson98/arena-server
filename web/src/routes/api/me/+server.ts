import { json } from '@sveltejs/kit';
import {
	GLOBAL,
	authLimits,
	clientKey,
	deployment,
	takeAll,
	tooManyRequests,
	unknownClient
} from '#lib/server/auth/index.js';
import { logConfigFailure } from '#lib/server/auth/route.js';
import type { RequestHandler } from './$types';

const NO_STORE = { 'cache-control': 'no-store' };

// The signed-in player for client-side personal UI. Read-only (nothing a cross-site request
// could change), no CORS headers (other origins cannot read it), never cached.
export const GET: RequestHandler = ({ locals, getClientAddress }) => {
	const now = Date.now();
	let secure: boolean;
	try {
		secure = deployment().secureCookies;
	} catch (cause) {
		logConfigFailure(locals.requestId, cause);
		return json({ error: 'not_configured' }, { status: 503, headers: NO_STORE });
	}

	const key = clientKey({ getClientAddress }, secure);
	if (key === null) return unknownClient();
	const { user, session } = locals;
	const limit = takeAll(
		[
			[authLimits.meIp, key],
			...(user ? [[authLimits.meUser, user.lichessId] as const] : []),
			[authLimits.meGlobal, GLOBAL]
		],
		now
	);
	if (!limit.ok) return tooManyRequests(limit.retryAfterSeconds);

	return json(
		{
			authenticated: user !== null,
			user: user && { lichessId: user.lichessId, username: user.username, title: user.title },
			roles: user?.roles ?? [],
			permissions: user?.permissions ?? [],
			season: null,
			session: session && {
				expiresAt: session.expiresAt,
				adminVerifiedUntil: session.adminVerifiedUntil
			}
		},
		{ headers: NO_STORE }
	);
};
