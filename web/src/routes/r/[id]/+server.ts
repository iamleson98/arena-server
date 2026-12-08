import { db } from '#lib/server/db/index.js';
import { clickResponse } from '#lib/server/sponsors/http.js';
import { sponsorStats } from '#lib/server/sponsors/runtime.js';
import type { RequestHandler } from './$types';

// Never reads a session; the target is the stored link, no query parameter is ever followed.
export const GET: RequestHandler = ({ params, request, getClientAddress }) => {
	let address: string | null = null;
	try {
		address = getClientAddress();
	} catch {
		// An unknown address redirects but is not counted.
	}
	return clickResponse(db(), sponsorStats(), {
		id: params.id,
		request,
		address,
		now: Date.now()
	});
};
