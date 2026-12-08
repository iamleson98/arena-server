/**
 * Which requests resolve a session. Public poll endpoints (`/api/live/standings`,
 * `/api/season/status`, `/api/time`), health checks, sponsor redirects and sponsor media
 * (`/media/*`) never do: they must stay cacheable and must never touch a session. `/api/me`,
 * `/api/me/participation`, `/api/me/account`, `/api/play/ticket`, the pages (including the join,
 * appeal and account form actions), `/auth/*` and `/admin/**` do. A new session-aware endpoint
 * under `/api/` has to be added to `SESSION_API_PATHS`.
 */
const SESSION_API_PATHS = new Set([
	'/api/me',
	'/api/me/participation',
	'/api/me/account',
	'/api/play/ticket'
]);

const ADMIN_PATH = /^(\/(en|vi))?\/admin(\/|$)/i;

/** The path as SvelteKit routes it: percent-decoded, duplicate leading slashes collapsed. */
function routedPath(pathname: string): string | null {
	try {
		return decodeURIComponent(pathname).replace(/^\/{2,}/, '/');
	} catch {
		return null;
	}
}

/**
 * An admin path the way the router sees it (percent-decoded, repeated slashes collapsed), or
 * `undefined` when it cannot be decoded. Case and language prefix are kept: callers that
 * must be strict compare it as is, callers that must be thorough fold them.
 */
export function canonicalAdminPath(pathname: string): string | undefined {
	const decoded = routedPath(pathname);
	return decoded === null ? undefined : decoded.replace(/\/{2,}/g, '/');
}

/** `/admin/**` in any spelling the router could match (deny by default when undecodable). */
export function isAdminPath(pathname: string): boolean {
	const decoded = routedPath(pathname);
	return decoded === null || ADMIN_PATH.test(decoded) || ADMIN_PATH.test(pathname);
}

export function resolvesSession(pathname: string): boolean {
	const decoded = routedPath(pathname) ?? pathname;
	if (SESSION_API_PATHS.has(decoded)) return true;
	return !/^\/(api|healthz|r|media)(\/|$)/i.test(decoded);
}
