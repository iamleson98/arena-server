import { error } from '@sveltejs/kit';
import { db } from '#lib/server/db/index.js';
import { getTournament } from '#lib/server/portal/index.js';
import type { PageServerLoad } from './$types';

const PAGE_SIZE = 50;

// Anonymous and cacheable: the results are the mirrored Lichess rows, shown as mirrored.
export const load: PageServerLoad = ({ params, url }) => {
	const page = Math.min(1000, Math.max(1, Math.trunc(Number(url.searchParams.get('page'))) || 1));
	const model = getTournament(db(), params.id, { page, pageSize: PAGE_SIZE }, Date.now());
	if (!model) error(404, 'not_found');
	return { model };
};
