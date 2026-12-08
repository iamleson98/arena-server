import { redirect } from '@sveltejs/kit';
import { cookieOptions, deployment, revokeSession, safeReturnTo } from '#lib/server/auth/index.js';
import { configFailure, requireSameOrigin } from '#lib/server/auth/route.js';
import { db } from '#lib/server/db/index.js';
import type { RequestHandler } from './$types';

// Form post (`<form method="post" action="/auth/logout">`): same-origin only, idempotent.
export const POST: RequestHandler = async (event) => {
	let config: ReturnType<typeof deployment>;
	try {
		config = deployment();
	} catch (cause) {
		configFailure(event.locals.requestId, cause);
	}
	requireSameOrigin(event.request, config.origin);

	const form = await event.request.formData().catch(() => null);
	if (event.locals.session) revokeSession(db(), event.locals.session.id);
	if (event.locals.hasSession) {
		event.cookies.delete(config.cookieNames.session, cookieOptions(config));
	}
	redirect(303, safeReturnTo(form?.get('returnTo')));
};
