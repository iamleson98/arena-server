import { db } from '#lib/server/db/index.js';
import { seasonStatusResponse } from '#lib/server/standings/api.js';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = () => seasonStatusResponse(db(), Date.now());
