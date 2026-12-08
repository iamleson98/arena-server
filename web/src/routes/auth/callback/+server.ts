import { redirect } from '@sveltejs/kit';
import {
	GLOBAL,
	adminIds,
	authLimits,
	clientKey,
	completeLogin,
	cookieOptions,
	deployment,
	oauthSettings,
	readCookie,
	revokeSession,
	takeAll,
	tooManyRequests,
	truncateUserAgent,
	unknownClient
} from '#lib/server/auth/index.js';
import { authErrorLocation, configFailure } from '#lib/server/auth/route.js';
import { db } from '#lib/server/db/index.js';
import type { RequestHandler } from './$types';

// The Lichess redirect target. The code and state in this URL are consumed here and the answer
// is always a redirect, so neither stays in the address bar, history or a Referer. The Lichess
// calls use the process's global `fetch` (no cookies are forwarded), never `event.fetch`.
export const GET: RequestHandler = async (event) => {
	const now = Date.now();
	let config: ReturnType<typeof deployment>;
	let settings: ReturnType<typeof oauthSettings>;
	let admins: ReturnType<typeof adminIds>;
	try {
		config = deployment();
		settings = oauthSettings();
		admins = adminIds();
	} catch (cause) {
		configFailure(event.locals.requestId, cause);
	}

	const key = clientKey(event, config.secureCookies);
	if (key === null) return unknownClient();
	const limit = takeAll(
		[
			[authLimits.callbackIp, key],
			[authLimits.callbackGlobal, GLOBAL]
		],
		now
	);
	if (!limit.ok) return tooManyRequests(limit.retryAfterSeconds);

	const params = event.url.searchParams;
	const result = await completeLogin(
		db(),
		settings,
		admins,
		{
			code: params.get('code'),
			state: params.get('state'),
			error: params.get('error'),
			binder: readCookie(event.request.headers.get('cookie'), config.cookieNames.oauth),
			userAgent: truncateUserAgent(event.request.headers.get('user-agent')),
			now
		},
		(input, init) => fetch(input, init)
	);
	event.cookies.delete(config.cookieNames.oauth, cookieOptions(config));
	if (!result.ok) redirect(303, authErrorLocation(result.reason));

	// A browser that signs in again does not keep the session it had.
	if (event.locals.session) revokeSession(db(), event.locals.session.id);
	// The only place the session cookie is ever set. Its lifetime is the hard limit of the
	// session; sliding is server-side, so the cookie is never re-sent.
	event.cookies.set(
		config.cookieNames.session,
		result.token,
		cookieOptions(config, result.maxAgeSeconds)
	);
	redirect(303, result.redirectTo);
};
