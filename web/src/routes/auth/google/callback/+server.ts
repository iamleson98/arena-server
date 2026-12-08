import { redirect } from '@sveltejs/kit';
import { localePath } from '#lib/i18n/locales.js';
import {
	GLOBAL,
	KNOWN_DEVICE_MAX_AGE_SECONDS,
	adminIds,
	authLimits,
	clientKey,
	completeOidc,
	cookieOptions,
	deployment,
	deviceAccountOf,
	googleClient,
	googleSignIn,
	issueKnownDevice,
	jwksFor,
	knownDeviceKey,
	linkGoogle,
	readCookie,
	revokeSession,
	takeAll,
	tooManyRequests,
	truncateUserAgent,
	unknownClient
} from '#lib/server/auth/index.js';
import { authErrorLocation, configFailure } from '#lib/server/auth/route.js';
import { db } from '#lib/server/db/index.js';
import { mailer } from '#lib/server/mail/index.js';
import type { RequestHandler } from './$types';

// The Google redirect target. The code and state in this URL are consumed here and the answer
// is always a redirect, so neither stays in the address bar, history or a Referer. The calls to
// Google use the process's global `fetch` (no cookies are forwarded), never `event.fetch`.
export const GET: RequestHandler = async (event) => {
	const now = Date.now();
	let config: ReturnType<typeof deployment>;
	let client: ReturnType<typeof googleClient>;
	let admins: ReturnType<typeof adminIds>;
	let deviceKey: Buffer;
	try {
		config = deployment();
		client = googleClient();
		admins = adminIds();
		deviceKey = knownDeviceKey();
	} catch (cause) {
		configFailure(event.locals.requestId, cause);
	}
	if (client === null) redirect(303, authErrorLocation('not_configured'));

	const key = clientKey(event, config.secureCookies);
	if (key === null) return unknownClient();
	const limit = takeAll(
		[
			[authLimits.oidcIp, key],
			[authLimits.oidcGlobal, GLOBAL]
		],
		now
	);
	if (!limit.ok) return tooManyRequests(limit.retryAfterSeconds);

	const params = event.url.searchParams;
	const result = await completeOidc(
		db(),
		client,
		{
			code: params.get('code'),
			state: params.get('state'),
			error: params.get('error'),
			binder: readCookie(event.request.headers.get('cookie'), config.cookieNames.oauth),
			now
		},
		{ fetch: (input, init) => fetch(input, init), jwks: jwksFor(client.jwksUri) }
	);
	event.cookies.delete(config.cookieNames.oauth, cookieOptions(config));
	if (!result.ok) redirect(303, authErrorLocation(result.reason));
	// the page the sign-in started from tells the language of what follows
	const locale =
		result.redirectTo === '/en' || result.redirectTo.startsWith('/en/') ? 'en' : 'vi';

	if (result.purpose === 'link') {
		// the person who started the link must still be the one signed in here
		const user = event.locals.user;
		if (!user || result.userId === null || user.id !== result.userId) {
			redirect(303, authErrorLocation('state_invalid'));
		}
		const linked = linkGoogle(
			db(),
			{ mailer: mailer(), origin: config.origin, locale },
			{ userId: user.id, claims: result.claims, now }
		);
		if (!linked.ok) redirect(303, authErrorLocation(linked.reason));
		redirect(303, result.redirectTo);
	}

	const outcome = googleSignIn(db(), admins, {
		claims: result.claims,
		userAgent: truncateUserAgent(event.request.headers.get('user-agent')),
		now
	});
	if (outcome.kind === 'refused') redirect(303, authErrorLocation(outcome.reason));
	if (outcome.kind === 'signup') {
		// a new Google account: the person chooses a display name first (/signup/google)
		event.cookies.set(
			config.cookieNames.signup,
			outcome.pendingToken,
			cookieOptions(config, outcome.maxAgeSeconds)
		);
		redirect(303, localePath('/signup/google', locale));
	}
	// A browser that signs in again does not keep the session it had.
	if (event.locals.session) revokeSession(db(), event.locals.session.id);
	// The session cookie's lifetime is the hard limit of the session; sliding is server-side.
	event.cookies.set(
		config.cookieNames.session,
		outcome.session.token,
		cookieOptions(config, outcome.session.maxAgeSeconds)
	);
	// an account with a password: this browser is now a known device of it (password sign-ins
	// from here have limits of their own); a Google-only account has no password to protect
	const device = deviceAccountOf(db(), outcome.userId);
	if (device !== null) {
		event.cookies.set(
			config.cookieNames.knownDevice,
			issueKnownDevice(deviceKey, device),
			cookieOptions(config, KNOWN_DEVICE_MAX_AGE_SECONDS)
		);
	}
	redirect(303, result.redirectTo);
};
