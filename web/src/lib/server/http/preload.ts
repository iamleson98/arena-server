/**
 * SvelteKit's `preload` option: the default (scripts and styles) plus the two Inter faces every page
 * renders with, Latin and Vietnamese, so text never waits for the stylesheet to discover them.
 */
export function preloadAsset({ type, path }: { type: string; path: string }): boolean {
	if (type === 'js' || type === 'css') return true;
	return type === 'font' && /\/inter-(latin|vietnamese)-wght-normal\.[^/]*woff2$/.test(path);
}
