import { json } from '@sveltejs/kit';
import type { AccountInfo } from '#lib/features/auth/types.js';
import {
	GLOBAL,
	accountView,
	authLimits,
	clientKey,
	deployment,
	takeAll,
	tooManyRequests,
	unknownClient
} from '#lib/server/auth/index.js';
import { logConfigFailure } from '#lib/server/auth/route.js';
import { db } from '#lib/server/db/index.js';
import type { RequestHandler } from './$types';

const NO_STORE = { 'cache-control': 'no-store' };

// The signed-in account as `/me` shows it: display name, sign-in email, whether a password is
// set, the linked Google address, the guardian's consent and how long this session may still
// start a Google link. Never a hash or a token; never cached; a 401 signed out.
export const GET: RequestHandler = ({ locals, getClientAddress }) => {
	const now = Date.now();
	let secure: boolean;
	try {
		secure = deployment().secureCookies;
	} catch (cause) {
		logConfigFailure(locals.requestId, cause);
		return json({ error: 'not_configured' }, { status: 503, headers: NO_STORE });
	}
	const { user, session } = locals;
	if (!user || !session)
		return json({ authenticated: false }, { status: 401, headers: NO_STORE });

	const key = clientKey({ getClientAddress }, secure);
	if (key === null) return unknownClient();
	const limit = takeAll(
		[
			[authLimits.meIp, key],
			[authLimits.meUser, String(user.id)],
			[authLimits.meGlobal, GLOBAL]
		],
		now
	);
	if (!limit.ok) return tooManyRequests(limit.retryAfterSeconds);

	const account: AccountInfo | null = accountView(db(), user.id, session.id, now);
	if (!account) return json({ authenticated: false }, { status: 401, headers: NO_STORE });
	return json({ account }, { headers: NO_STORE });
};
