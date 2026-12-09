import { error } from '@sveltejs/kit';
import { db } from '#lib/server/db/index.js';
import { getGamePgn } from '#lib/server/portal/index.js';
import { REPLAY_CACHE_CONTROL } from '#lib/server/http/headers.js';
import type { RequestHandler } from './$types';

// The mirrored game as PGN, with portal names and `[%clk]` comments. A game not mirrored yet is a
// 404 (the live page offers its own download from arena's archive).
export const GET: RequestHandler = ({ params, url }) => {
	const pgn = getGamePgn(db(), params.id, url.origin);
	if (pgn === null) error(404, 'not_found');
	return new Response(pgn, {
		headers: {
			'content-type': 'application/x-chess-pgn; charset=utf-8',
			'content-disposition': `attachment; filename="${params.id}.pgn"`,
			'cache-control': REPLAY_CACHE_CONTROL
		}
	});
};
