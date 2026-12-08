import { error } from '@sveltejs/kit';
import { isGameId } from '#lib/arena-client/index.js';
import type { PageLoad } from './$types';

export const load: PageLoad = ({ params }) => {
	if (!isGameId(params.id)) error(404, 'not found');
	return { id: params.id };
};
