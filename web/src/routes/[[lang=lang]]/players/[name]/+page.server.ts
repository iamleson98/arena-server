import { error, redirect } from '@sveltejs/kit';
import { db } from '#lib/server/db/index.js';
import { getPlayer } from '#lib/server/portal/index.js';
import type { PageServerLoad } from './$types';

// Anonymous and cacheable, read from the arena mirror. A disabled account, or one with neither a
// listed game nor a trophy, is a plain 404; another spelling of the name moves to the canonical one.
export const load: PageServerLoad = ({ params, url }) => {
	const found = getPlayer(db(), params.name, { before: url.searchParams.get('before') });
	if (found.kind === 'missing') error(404, 'not_found');
	if (found.kind === 'moved') {
		const prefix = params.lang ? `/${params.lang}` : '';
		redirect(301, `${prefix}/players/${encodeURIComponent(found.name)}${url.search}`);
	}
	return { player: found.player };
};
