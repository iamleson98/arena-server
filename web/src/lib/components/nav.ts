import type { TranslationKey } from '#lib/i18n/index.js';

export type NavItem = { path: string; label: TranslationKey; tab: boolean };

/** Bottom tab bar (mobile) shows `tab` items; the top nav (>= 768px) shows all of them. */
export const NAV_ITEMS: readonly NavItem[] = [
	{ path: '/', label: 'nav.home', tab: true },
	{ path: '/standings', label: 'nav.standings', tab: true },
	{ path: '/tournaments', label: 'nav.tournaments', tab: true },
	{ path: '/me', label: 'nav.me', tab: true },
	{ path: '/rules', label: 'nav.rules', tab: false },
	{ path: '/sponsors', label: 'nav.sponsors', tab: false }
];
