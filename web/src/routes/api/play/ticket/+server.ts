import { json } from '@sveltejs/kit';
import {
	cookieOptions,
	deployment,
	safeErrorMessage,
	tooManyRequests,
	verifySameOrigin,
	type Deployment
} from '#lib/server/auth/index.js';
import { logConfigFailure } from '#lib/server/auth/route.js';
import { db } from '#lib/server/db/index.js';
import { logger } from '#lib/server/http/logger.js';
import {
	DEVICE_COOKIE_MAX_AGE_SECONDS,
	deviceCookieName,
	grantTicket,
	isDeviceId,
	newDeviceId,
	ticketKeys,
	ticketLimits,
	type TicketKeys
} from '#lib/server/ticket/index.js';
import type { RequestHandler } from './$types';

const NO_STORE = { 'cache-control': 'no-store' };

const refuse = (status: number, error: string): Response =>
	json({ error }, { status, headers: NO_STORE });

// The arena ticket of the signed-in player (PROTOCOL section 5.2), fetched by the play socket just
// before it connects: `{ticket, exp}`, valid 30 s, single use, never cached. Same-origin POST only
// (the hook checks it for every mutation; checked again here), about six a minute per user, and
// refused with a stable code (403 `{error}`) for a disabled account, an unproven email, rules not
// accepted or a name arena would refuse. The first ticket of a browser sets its device cookie.
export const POST: RequestHandler = ({ request, locals, cookies }) => {
	const now = Date.now();
	let config: Deployment;
	try {
		config = deployment();
	} catch (cause) {
		logConfigFailure(locals.requestId, cause);
		return refuse(503, 'unavailable');
	}
	if (!verifySameOrigin(request, config.origin).ok) return refuse(403, 'forbidden');
	const { user } = locals;
	if (!user) return refuse(401, 'unauthenticated');

	const limit = ticketLimits.user.take(String(user.id), now);
	if (!limit.ok) return tooManyRequests(limit.retryAfterSeconds);

	let keys: TicketKeys;
	try {
		keys = ticketKeys();
	} catch (cause) {
		logger.error(
			{ requestId: locals.requestId, detail: safeErrorMessage(cause) },
			'arena tickets are not configured'
		);
		return refuse(503, 'unavailable');
	}

	const cookie = deviceCookieName(config.secureCookies);
	const known = cookies.get(cookie);
	const deviceId = isDeviceId(known) ? known : newDeviceId();
	const grant = grantTicket(db(), user, deviceId, keys, now);
	if (!grant.ok) return refuse(403, grant.refusal);
	if (deviceId !== known) {
		cookies.set(cookie, deviceId, cookieOptions(config, DEVICE_COOKIE_MAX_AGE_SECONDS));
	}
	return json({ ticket: grant.ticket, exp: grant.exp }, { headers: NO_STORE });
};
