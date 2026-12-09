import { nameKey, normaliseName } from '../auth/names.ts';

// Cloudflare `Cache-Tag` values for the public responses the edge may cache, and the tags a change
// purges (`server/standings/purge.ts`). Every public page renders the season chip from the root
// layout, so each one carries `season`; the rest narrow a purge to the pages that show the data.

export const SEASON_TAG = 'season';
export const STANDINGS_TAG = 'standings';
export const SPONSORS_TAG = 'sponsors';
export const LEADERBOARD_TAG = 'leaderboard';

/** The tag of a player's profile, from their `user.name_key`. */
export const playerTag = (key: string): string => `player:${encodeURIComponent(key)}`;

/** The tag of a mirrored game's replay page and its PGN. */
export const gameTag = (id: string): string => `game:${encodeURIComponent(id)}`;

const LANG_PREFIX = /^\/en(?=\/|$)/;

/**
 * The page path without the `/en` prefix. A `__data.json` request reaches the hooks with its page's
 * own path (SvelteKit strips the suffix), so page data gets the page's tags.
 */
function pagePath(pathname: string): string {
	const path = pathname.replace(LANG_PREFIX, '');
	return path === '' ? '/' : path.replace(/(.)\/$/, '$1');
}

function segment(value: string): string | null {
	try {
		return decodeURIComponent(value);
	} catch {
		return null;
	}
}

/** The cache tags of a public cacheable response, derived from its path. */
export function cacheTagsFor(pathname: string): string[] {
	if (pathname === '/api/live/standings') return [SEASON_TAG, STANDINGS_TAG];
	if (pathname === '/api/sponsors') return [SPONSORS_TAG];
	const path = pagePath(pathname);
	if (path === '/') return [SEASON_TAG, STANDINGS_TAG, SPONSORS_TAG];
	if (path === '/standings') return [SEASON_TAG, STANDINGS_TAG];
	if (path === '/sponsors') return [SEASON_TAG, SPONSORS_TAG];
	const player = /^\/players\/([^/]+)$/.exec(path);
	if (player) {
		const name = segment(player[1]);
		const key = name === null ? '' : nameKey(normaliseName(name));
		return key === '' ? [SEASON_TAG] : [SEASON_TAG, playerTag(key)];
	}
	const game = /^\/game\/([^/]+)(\/pgn)?$/.exec(path);
	if (game) {
		const id = segment(game[1]);
		const tags = id === null ? [] : [gameTag(id)];
		return game[2] ? tags : [SEASON_TAG, ...tags];
	}
	if (/^\/leaderboard(\/[^/]+)?$/.test(path)) return [SEASON_TAG, LEADERBOARD_TAG];
	return [SEASON_TAG];
}
