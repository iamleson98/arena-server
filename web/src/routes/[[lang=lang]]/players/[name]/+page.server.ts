import { error } from '@sveltejs/kit';
import { db } from '#lib/server/db/index.js';
import { getPlayer } from '#lib/server/portal/index.js';
import type { PageServerLoad } from './$types';

// Anonymous and cacheable. Only active participants and trophy holders have a profile; anyone
// else is a plain 404 so a profile never reveals an exclusion.
export const load: PageServerLoad = ({ params }) => {
	const player = getPlayer(db(), params.username, Date.now());
	if (!player) error(404, 'not_found');
	return { player };
};
