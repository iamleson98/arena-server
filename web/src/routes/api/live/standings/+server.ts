import { db } from '#lib/server/db/index.js';
import { liveStandingsResponse } from '#lib/server/standings/api.js';
import type { RequestHandler } from './$types';

// Public and cacheable for every viewer: no cookies, no personal data, ETag for revalidation.
export const GET: RequestHandler = ({ url, request }) =>
	liveStandingsResponse(db(), url, request.headers.get('if-none-match'), Date.now());
