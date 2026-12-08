import type { TranslationKey } from '#lib/i18n/index.js';

export type NavItem = { path: string; label: TranslationKey; tab: boolean; bar: boolean };

/**
 * The bottom tab bar (mobile, at most 5) shows `tab` items; the top nav (>= 768px) shows `bar`
 * items. Home and the account stay out of the top nav: the logo and the account button cover them.
 */
export const NAV_ITEMS: readonly NavItem[] = [
	{ path: '/', label: 'nav.home', tab: true, bar: false },
	{ path: '/play', label: 'nav.play', tab: true, bar: true },
	{ path: '/watch', label: 'nav.watch', tab: true, bar: true },
	{ path: '/standings', label: 'nav.standings', tab: true, bar: true },
	{ path: '/tournaments', label: 'nav.tournaments', tab: false, bar: true },
	{ path: '/me', label: 'nav.me', tab: true, bar: false },
	{ path: '/rules', label: 'nav.rules', tab: false, bar: true },
	{ path: '/sponsors', label: 'nav.sponsors', tab: false, bar: true }
];

/** Whether `item` is the current section: home matches exactly, the rest by path prefix. */
export function isActive(item: string, current: string): boolean {
	if (item === '/') return current === '/';
	return current === item || current.startsWith(`${item}/`);
}
