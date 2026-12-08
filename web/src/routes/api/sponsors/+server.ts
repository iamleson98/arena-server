import { db } from '#lib/server/db/index.js';
import { publicSponsorsResponse } from '#lib/server/sponsors/http.js';
import type { RequestHandler } from './$types';

// Public and cacheable for every viewer: no cookies, no personal data.
export const GET: RequestHandler = () => publicSponsorsResponse(db(), Date.now());
