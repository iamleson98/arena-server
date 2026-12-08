import { db } from '#lib/server/db/index.js';
import { listPublic } from '#lib/server/sponsors/service.js';
import type { PageServerLoad } from './$types';

// Anonymous and cacheable: the public sponsor list (no amounts unless the owner chose to show them).
export const load: PageServerLoad = () => {
	const now = Date.now();
	return { sponsors: listPublic(db(), now) };
};
