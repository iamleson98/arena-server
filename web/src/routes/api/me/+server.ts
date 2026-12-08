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

/** The answer for a request without a session: a constant, so it costs nothing to give. */
const ANONYMOUS = JSON.stringify({
	authenticated: false,
	user: null,
	roles: [],
	permissions: [],
	season: null,
	session: null
});

// The signed-in player for client-side personal UI. Read-only (nothing a cross-site request
// could change), no CORS headers (other origins cannot read it), never cached. Anonymous visitors
// get the constant answer before any limiter: a crowd of them must never spend the global budget
// that signed-in players need.
export const GET: RequestHandler = ({ locals, getClientAddress }) => {
	if (!locals.hasSession) {
		return new Response(ANONYMOUS, {
			headers: { ...NO_STORE, 'content-type': 'application/json' }
		});
	}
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
			...(user ? [[authLimits.meUser, String(user.id)] as const] : []),
			[authLimits.meGlobal, GLOBAL]
		],
		now
	);
	if (!limit.ok) return tooManyRequests(limit.retryAfterSeconds);

	return json(
		{
			authenticated: user !== null,
			user: user && { displayName: user.displayName, emailVerified: user.emailVerified },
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
