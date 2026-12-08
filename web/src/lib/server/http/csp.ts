import type { sveltekit } from '@sveltejs/kit/vite';

/** The directives type of the kit's `csp` option (the package does not export it by name). */
type CspDirectives = NonNullable<
	NonNullable<NonNullable<Parameters<typeof sveltekit>[0]>['csp']>['directives']
>;

// Single source of the Content-Security-Policy: vite.config.ts hands it to SvelteKit (hash
// mode adds the hash of each page's inline bootstrap script to script-src) and headers.ts
// reuses the restrictive API policy for responses that are not HTML pages.
//
// style-src-attr 'unsafe-inline': sui components set `style="..."` attributes (skeleton
// sizes, floating positions). Only the attribute form is opened; `<style>` elements and
// stylesheets stay 'self' (production CSS is external files).
const sources = <T extends string>(...list: T[]): T[] => list;

export const CSP_DIRECTIVES = {
	'default-src': sources('self'),
	'script-src': sources('self'),
	'style-src': sources('self'),
	'style-src-attr': sources('unsafe-inline'),
	'img-src': sources('self', 'data:'),
	'font-src': sources('self'),
	'connect-src': sources('self'),
	'object-src': sources('none'),
	'frame-ancestors': sources('none'),
	'base-uri': sources('none'),
	'form-action': sources('self')
};

/**
 * The `connect-src` sources of the arena game server at `arenaUrl` (PUBLIC_ARENA_URL): its HTTP
 * origin (`/pub/v1`) and the matching WebSocket origin (`/ws`, `/watch`). None when unset or a
 * path on this site (the dev proxy `/__arena`, covered by 'self').
 */
export function arenaConnectSources(arenaUrl: string | undefined): string[] {
	if (!arenaUrl || arenaUrl.startsWith('/')) return [];
	let url: URL;
	try {
		url = new URL(arenaUrl);
	} catch {
		throw new Error('PUBLIC_ARENA_URL must be an http(s) URL or a path');
	}
	if (url.protocol !== 'https:' && url.protocol !== 'http:') {
		throw new Error('PUBLIC_ARENA_URL must be an http(s) URL or a path');
	}
	return [url.origin, `${url.protocol === 'https:' ? 'wss:' : 'ws:'}//${url.host}`];
}

/** The page policy with the arena game server allowed in `connect-src`. */
export function cspDirectives(arenaUrl: string | undefined): CspDirectives {
	// host sources are checked by arenaConnectSources; the kit type only knows literal shapes
	const connect = [
		...CSP_DIRECTIVES['connect-src'],
		...arenaConnectSources(arenaUrl)
	] as NonNullable<CspDirectives['connect-src']>;
	return { ...CSP_DIRECTIVES, 'connect-src': connect };
}

/** Policy for responses that are not pages (JSON, text): nothing may load or frame them. */
export const API_CSP = "default-src 'none'; frame-ancestors 'none'; base-uri 'none'";
