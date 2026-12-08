import { json } from '@sveltejs/kit';
import { buildParticipationView } from '#lib/features/account/participation.server.js';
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
import { db } from '#lib/server/db/index.js';
import type { RequestHandler } from './$types';

const NO_STORE = { 'cache-control': 'no-store' };

// The player's own participation, polled by the join flow every ten seconds: season basics,
// status and next step, the eligibility checklist and the appeal state. Read-only, mirror only,
// never cached, and a 401 without a session.
export const GET: RequestHandler = ({ locals, getClientAddress }) => {
	const now = Date.now();
	let secure: boolean;
	try {
		secure = deployment().secureCookies;
	} catch (cause) {
		logConfigFailure(locals.requestId, cause);
		return json({ error: 'not_configured' }, { status: 503, headers: NO_STORE });
	}
	const { user } = locals;
	if (!user) return json({ authenticated: false }, { status: 401, headers: NO_STORE });

	const key = clientKey({ getClientAddress }, secure);
	if (key === null) return unknownClient();
	const limit = takeAll(
		[
			[authLimits.meIp, key],
			[authLimits.meUser, user.lichessId],
			[authLimits.meGlobal, GLOBAL]
		],
		now
	);
	if (!limit.ok) return tooManyRequests(limit.retryAfterSeconds);

	const view = buildParticipationView(db(), user.lichessId, now);
	if (!view) return json({ authenticated: false }, { status: 401, headers: NO_STORE });
	return json(view, { headers: NO_STORE });
};
