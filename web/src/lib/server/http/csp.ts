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

/** Policy for responses that are not pages (JSON, text): nothing may load or frame them. */
export const API_CSP = "default-src 'none'; frame-ancestors 'none'; base-uri 'none'";
