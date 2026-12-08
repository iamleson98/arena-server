import { redirect } from '@sveltejs/kit';
import {
	GLOBAL,
	OAUTH_STATE_TTL_MS,
	authLimits,
	beginOidc,
	clientKey,
	cookieOptions,
	deployment,
	googleClient,
	maxPendingStates,
	recentlyReauthenticated,
	safeReturnTo,
	serviceBusy,
	takeAll,
	tooManyRequests,
	unknownClient
} from '#lib/server/auth/index.js';
import { authErrorLocation, configFailure, requireSameOrigin } from '#lib/server/auth/route.js';
import { db } from '#lib/server/db/index.js';
import type { RequestHandler } from './$types';

// Starts a Google sign-in (or, with `purpose=link` from a signed-in `/me`, a link): a form POST,
// same-origin only, so no other site can start one in this browser. A link also needs the
// password entered again on this session within the last 5 minutes, so a borrowed or stolen
// session alone cannot attach the thief's Google account. A stored single-use state plus a
// cookie that binds this browser; the answer is a redirect to Google.
export const POST: RequestHandler = async (event) => {
	const now = Date.now();
	let config: ReturnType<typeof deployment>;
	let client: ReturnType<typeof googleClient>;
	let maxPending: number;
	try {
		config = deployment();
		client = googleClient();
		maxPending = maxPendingStates();
	} catch (cause) {
		configFailure(event.locals.requestId, cause);
	}
	requireSameOrigin(event.request, config.origin);
	if (client === null) redirect(303, authErrorLocation('not_configured'));

	const key = clientKey(event, config.secureCookies);
	if (key === null) return unknownClient();
	// Turnstile hook point: a refusal here is where a Cloudflare challenge replaces the 429.
	const limit = takeAll(
		[
			[authLimits.oidcIp, key],
			[authLimits.oidcGlobal, GLOBAL]
		],
		now
	);
	if (!limit.ok) return tooManyRequests(limit.retryAfterSeconds);

	const form = await event.request.formData().catch(() => null);
	const returnTo = form?.get('returnTo');
	const link = form?.get('purpose') === 'link';
	const { user, session } = event.locals;
	if (link && (!user || !session)) redirect(303, authErrorLocation('invalid_request'));
	if (!link && user) redirect(303, safeReturnTo(returnTo));
	if (
		link &&
		user &&
		session &&
		!recentlyReauthenticated(db(), { sessionId: session.id, userId: user.id, now })
	) {
		redirect(303, authErrorLocation('reauth_required'));
	}

	const started = beginOidc(db(), client, {
		purpose: link ? 'link' : 'signin',
		userId: link && user ? user.id : null,
		returnTo,
		now,
		maxPendingStates: maxPending
	});
	if (started === null) return serviceBusy(30);
	event.cookies.set(
		config.cookieNames.oauth,
		started.binder,
		cookieOptions(config, OAUTH_STATE_TTL_MS / 1000)
	);
	// only the provider's authorization endpoint is an allowed external target
	redirect(303, started.authorizeUrl, {
		external: [new URL(client.authorizationEndpoint).origin]
	});
};
