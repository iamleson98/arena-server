import { db } from '#lib/server/db/index.js';
import { getHome } from '#lib/server/portal/index.js';
import type { PageServerLoad } from './$types';

// Anonymous and cacheable: reads the SQLite mirror only, never the session. Personal bits (own
// row, join call to action) come from client-side fetches.
export const load: PageServerLoad = () => ({ home: getHome(db(), Date.now()) });
