import { error } from '@sveltejs/kit';
import { isGameId } from '#lib/arena-client/index.js';
import { ARENA_FEED_JOB } from '#lib/server/arena/types.js';
import { db } from '#lib/server/db/index.js';
import { REPLAY_CACHE_CONTROL } from '#lib/server/http/headers.js';
import { getMirroredGame } from '#lib/server/portal/index.js';
import { mirrorHealth } from '#lib/server/portal/common.js';
import type { PageServerLoad } from './$types';

// A game in the mirror replays from SQLite with no socket. Otherwise arena still holds it (or the
// feed has not copied it yet): the live page, cached for seconds only (`applyCacheRules`).
export const load: PageServerLoad = ({ params, setHeaders }) => {
	if (!isGameId(params.id)) error(404, 'not_found');
	const database = db();
	const replay = getMirroredGame(database, params.id);
	if (replay) {
		setHeaders({ 'cache-control': REPLAY_CACHE_CONTROL });
		return { id: params.id, replay, mirror: null };
	}
	return {
		id: params.id,
		replay: null,
		mirror: mirrorHealth(database, ARENA_FEED_JOB, Date.now())
	};
};
