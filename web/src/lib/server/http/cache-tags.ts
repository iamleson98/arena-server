import { nameKey, normaliseName } from '../auth/names.ts';

// Cloudflare `Cache-Tag` values for the public responses the edge may cache, and the tags a change
// purges (`server/standings/purge.ts`). Every public page renders the season chip from the root
// layout, so each one carries `season`; the rest narrow a purge to the pages that show the data.

export const SEASON_TAG = 'season';
export const STANDINGS_TAG = 'standings';
export const SPONSORS_TAG = 'sponsors';

/** The tag of a player's profile, from their `user.name_key`. */
export const playerTag = (key: string): string => `player:${encodeURIComponent(key)}`;

/** The tag of a tournament's page. */
export const tournamentTag = (id: string): string => `tournament:${encodeURIComponent(id)}`;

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
		return key === ''
			? [SEASON_TAG, STANDINGS_TAG]
			: [SEASON_TAG, STANDINGS_TAG, playerTag(key)];
	}
	const tournament = /^\/tournaments\/([^/]+)$/.exec(path);
	if (tournament) {
		const id = segment(tournament[1]);
		return id === null
			? [SEASON_TAG, STANDINGS_TAG]
			: [SEASON_TAG, STANDINGS_TAG, tournamentTag(id)];
	}
	return [SEASON_TAG];
}
