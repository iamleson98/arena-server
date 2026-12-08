import type { TranslationKey } from '#lib/i18n/index.js';

export type AdminNavItem = {
	path: string;
	label: TranslationKey;
	/** A page that shows personal data or evidence: a full page load, so a missing step-up is asked for. */
	reload: boolean;
};

export type AdminNavGroup = { title: TranslationKey; items: AdminNavItem[] };

const item = (path: string, label: TranslationKey, reload = false): AdminNavItem => ({
	path,
	label,
	reload
});

/** Every admin area, in the order of the left rail. */
export const ADMIN_NAV: AdminNavGroup[] = [
	{
		title: 'admin.nav.group.overview',
		items: [item('/admin', 'admin.nav.dashboard')]
	},
	{
		title: 'admin.nav.group.season',
		items: [
			item('/admin/seasons', 'admin.nav.seasons'),
			item('/admin/participants', 'admin.nav.participants', true),
			item('/admin/tournaments', 'admin.nav.tournaments'),
			item('/admin/appeals', 'admin.nav.appeals', true),
			item('/admin/flags', 'admin.nav.flags', true),
			item('/admin/review', 'admin.nav.review', true)
		]
	},
	{
		title: 'admin.nav.group.portal',
		items: [
			item('/admin/sponsors', 'admin.nav.sponsors'),
			item('/admin/rules', 'admin.nav.rules'),
			item('/admin/announcements', 'admin.nav.announcements')
		]
	},
	{
		title: 'admin.nav.group.system',
		items: [
			item('/admin/sync', 'admin.nav.sync'),
			item('/admin/audit', 'admin.nav.audit', true),
			item('/admin/settings', 'admin.nav.settings')
		]
	}
];

/** The rail entry a path belongs to: the longest matching prefix (`/admin` only matches itself). */
export function activeNavPath(pathname: string): string | null {
	const flat = ADMIN_NAV.flatMap((group) => group.items.map((entry) => entry.path));
	const matches = flat.filter(
		(path) => pathname === path || (path !== '/admin' && pathname.startsWith(`${path}/`))
	);
	return matches.sort((a, b) => b.length - a.length)[0] ?? null;
}
