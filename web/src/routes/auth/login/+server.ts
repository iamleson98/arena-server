import { redirect } from '@sveltejs/kit';
import {
	GLOBAL,
	OAUTH_STATE_TTL_MS,
	authLimits,
	beginLogin,
	clientKey,
	cookieOptions,
	deployment,
	lichessPaused,
	oauthSettings,
	safeReturnTo,
	serviceBusy,
	takeAll,
	tooManyRequests,
	unknownClient
} from '#lib/server/auth/index.js';
import { authErrorLocation, configFailure } from '#lib/server/auth/route.js';
import { db } from '#lib/server/db/index.js';
import type { RequestHandler } from './$types';

// Starts the Lichess sign-in: a stored single-use state plus a cookie that binds this browser.
export const GET: RequestHandler = (event) => {
	const now = Date.now();
	let config: ReturnType<typeof deployment>;
	let settings: ReturnType<typeof oauthSettings>;
	try {
		config = deployment();
		settings = oauthSettings();
	} catch (cause) {
		configFailure(event.locals.requestId, cause);
	}

	const key = clientKey(event, config.secureCookies);
	if (key === null) return unknownClient();
	// Turnstile hook point: a refusal here is where a Cloudflare challenge replaces the 429.
	const limit = takeAll(
		[
			[authLimits.loginIp, key],
			[authLimits.loginGlobal, GLOBAL]
		],
		now
	);
	if (!limit.ok) return tooManyRequests(limit.retryAfterSeconds);

	const returnTo = event.url.searchParams.get('returnTo');
	if (event.locals.user) redirect(303, safeReturnTo(returnTo));
	// No new sign-in while Lichess is rate limiting us (the lane is paused).
	if (lichessPaused()) redirect(303, authErrorLocation('lichess_unavailable'));

	const started = beginLogin(db(), settings, { returnTo, now });
	if (started === null) return serviceBusy(30);
	event.cookies.set(
		config.cookieNames.oauth,
		started.binder,
		cookieOptions(config, OAUTH_STATE_TTL_MS / 1000)
	);
	// only Lichess is an allowed external target
	redirect(303, started.authorizeUrl, { external: [new URL(settings.lichessBase).origin] });
};
