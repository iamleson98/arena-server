import { redirect } from '@sveltejs/kit';
import {
	cookieOptions,
	deployment,
	requireUser,
	safeReturnTo,
	signOutEverywhere
} from '#lib/server/auth/index.js';
import { configFailure, requireSameOrigin } from '#lib/server/auth/route.js';
import { db } from '#lib/server/db/index.js';
import type { RequestHandler } from './$types';

// "Sign out everywhere": every session of the signed-in user, this browser's included (audited).
export const POST: RequestHandler = async (event) => {
	let config: ReturnType<typeof deployment>;
	try {
		config = deployment();
	} catch (cause) {
		configFailure(event.locals.requestId, cause);
	}
	requireSameOrigin(event.request, config.origin);

	const user = requireUser(event);
	const form = await event.request.formData().catch(() => null);
	signOutEverywhere(db(), user.id, Date.now());
	event.cookies.delete(config.cookieNames.session, cookieOptions(config));
	redirect(303, safeReturnTo(form?.get('returnTo')));
};
