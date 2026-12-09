import { cacheTagsFor } from './cache-tags.ts';
import { API_CSP } from './csp.ts';

const FORM_CONTENT_TYPES = [
	'application/x-www-form-urlencoded',
	'multipart/form-data',
	'text/plain'
];
const STATE_CHANGING = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

export const PUBLIC_CACHE_CONTROL = 'public, s-maxage=30, stale-while-revalidate=120';
export const NO_STORE = 'no-store';
/** A mirrored game never changes: the edge keeps its replay page and PGN for a day. */
export const REPLAY_CACHE_CONTROL = 'public, s-maxage=86400';

/** Headers every response carries. */
export const SECURITY_HEADERS: Readonly<Record<string, string>> = {
	'Strict-Transport-Security': 'max-age=63072000; includeSubDomains',
	'X-Content-Type-Options': 'nosniff',
	'Referrer-Policy': 'strict-origin-when-cross-origin',
	'Permissions-Policy':
		'camera=(), microphone=(), geolocation=(), payment=(), usb=(), interest-cohort=()',
	'Cross-Origin-Opener-Policy': 'same-origin'
};

const isHtml = (headers: Headers) => (headers.get('content-type') ?? '').startsWith('text/html');

/**
 * Adds the security headers; non-HTML responses also get the restrictive API policy. A handler's
 * own `Referrer-Policy` is kept (a sponsor redirect sends `no-referrer`: the browser applies the
 * header of a redirect response to the request it follows).
 */
export function applySecurityHeaders(headers: Headers): void {
	for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
		if (name === 'Referrer-Policy' && headers.has(name)) continue;
		headers.set(name, value);
	}
	if (!isHtml(headers) && !headers.has('content-security-policy'))
		headers.set('Content-Security-Policy', API_CSP);
}

/** Paths that are never cacheable by a shared cache, whoever asks. */
export function isPrivatePath(pathname: string): boolean {
	return /^\/(api|admin|r|healthz|auth)(\/|$)/.test(pathname);
}

/**
 * Read-only API responses that carry no personal data and set their own short shared-cache
 * header: the live standings every visitor polls (`s-maxage=5`) and the sponsor list
 * (`s-maxage=60`). Anonymous GET 200 only.
 */
const PUBLIC_API_PATHS = new Set(['/api/live/standings', '/api/sponsors']);

/**
 * Responses whose handler picks its own shared-cache lifetime: a `public` header it sets is kept,
 * anything else gets the fallback. A mirrored game never changes (its replay and PGN set a day);
 * a game still on arena renders the live page, cached briefly until the feed mirrors it.
 */
const CACHE_OVERRIDES: readonly { pattern: RegExp; fallback: string }[] = [
	{
		pattern: /^(?:\/en)?\/game\/[0-9A-Za-z]{8}(?:\/pgn)?\/?$/,
		fallback: 'public, s-maxage=5'
	}
];

const cacheOverrideFor = (pathname: string): string | null =>
	CACHE_OVERRIDES.find((o) => o.pattern.test(pathname))?.fallback ?? null;

export type CacheInput = {
	method: string;
	pathname: string;
	status: number;
	hasSession: boolean;
	headers: Headers;
	/**
	 * SvelteKit's `event.isDataRequest`: the page's `__data.json` (client-side navigation), whose
	 * `pathname` is the page's own. SvelteKit marks it `private, no-store` by default.
	 */
	dataRequest?: boolean;
};

/**
 * Decides `Cache-Control`. Anonymous public HTML and its `__data.json` (200, GET/HEAD) are
 * edge-cacheable alike; anything with a session, under /api, /admin, /r, errors and every other
 * method is `no-store`. A handler's own header is kept unless the request is private. Anonymous
 * cacheable responses never set cookies and carry their `Cache-Tag` for a targeted purge.
 */
export function applyCacheRules(input: CacheInput): void {
	const { method, pathname, status, hasSession, headers, dataRequest = false } = input;
	const html = isHtml(headers);
	const readOnly = method === 'GET' || method === 'HEAD';
	const publicApi = PUBLIC_API_PATHS.has(pathname) && headers.has('cache-control');
	const mustBePrivate =
		hasSession || (isPrivatePath(pathname) && !publicApi) || !readOnly || status >= 400;

	if (mustBePrivate) {
		headers.set('Cache-Control', NO_STORE);
		return;
	}
	if (publicApi) {
		headers.delete('Set-Cookie');
		headers.set('Cache-Tag', cacheTagsFor(pathname).join(','));
		return;
	}
	const fallback = cacheOverrideFor(pathname);
	if (fallback !== null) {
		const own = headers.get('cache-control') ?? '';
		headers.delete('Set-Cookie');
		headers.set('Cache-Control', own.startsWith('public') ? own : fallback);
		headers.set('Cache-Tag', cacheTagsFor(pathname).join(','));
		return;
	}
	if (html || dataRequest) {
		headers.delete('Set-Cookie');
		headers.set('Cache-Control', PUBLIC_CACHE_CONTROL);
		headers.set('Cache-Tag', cacheTagsFor(pathname).join(','));
		return;
	}
	if (!headers.has('cache-control')) headers.set('Cache-Control', NO_STORE);
}

export type OriginDecision = { ok: true } | { ok: false; reason: string };

/**
 * CSRF guard for state-changing requests that SvelteKit's own form check does not cover
 * (JSON `+server.ts` endpoints). A browser always sends `Origin` on these, so a missing or
 * foreign one is refused. `allowedOrigin` comes from env `ORIGIN`.
 */
export function checkOrigin(request: Request, allowedOrigin: string): OriginDecision {
	if (!STATE_CHANGING.has(request.method)) return { ok: true };
	const contentType = (request.headers.get('content-type') ?? '')
		.split(';')[0]
		.trim()
		.toLowerCase();
	if (FORM_CONTENT_TYPES.includes(contentType)) return { ok: true };
	const origin = request.headers.get('origin');
	if (!origin) return { ok: false, reason: 'missing origin' };
	if (origin !== allowedOrigin) return { ok: false, reason: 'cross-origin request' };
	return { ok: true };
}
