import { error } from '@sveltejs/kit';
import { isPerfSlug } from '#lib/features/ratings/perfs.js';
import { db } from '#lib/server/db/index.js';
import { getLeaderboard } from '#lib/server/portal/index.js';
import type { PageServerLoad } from './$types';

// Anonymous and cacheable: arena's board of one perf, as the sync job last mirrored it.
export const load: PageServerLoad = ({ params }) => {
	if (!isPerfSlug(params.perf)) error(404, 'not_found');
	return { board: getLeaderboard(db(), params.perf) };
};
