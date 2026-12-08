import type { Db } from '../db/connection.ts';
import { LOCALES, localePath } from '../../i18n/locales.ts';

const STATIC_PATHS = ['/', '/standings', '/tournaments', '/sponsors', '/rules'] as const;

const escapeXml = (text: string): string =>
	text
		.replaceAll('&', '&amp;')
		.replaceAll('<', '&lt;')
		.replaceAll('>', '&gt;')
		.replaceAll('"', '&quot;');

/** Every public path (without a language prefix): the fixed pages, tournaments and player profiles. */
export function publicPaths(db: Db): string[] {
	const tournaments = db.$client
		.prepare(
			`SELECT t.id FROM tournament t
			 JOIN season s ON s.id = t.season_id
			 WHERE t.status IN ('created', 'started', 'finished') ORDER BY t.starts_at DESC LIMIT 2000`
		)
		.all() as { id: string }[];
	const players = db.$client
		.prepare(
			`SELECT DISTINCT u.display_name AS name FROM season_participant p
			 JOIN user u ON u.id = p.user_id WHERE p.status = 'active'
			 ORDER BY p.user_id LIMIT 5000`
		)
		.all() as { name: string }[];
	return [
		...STATIC_PATHS,
		...tournaments.map((t) => `/tournaments/${t.id}`),
		...players.map((p) => `/players/${encodeURIComponent(p.name)}`)
	];
}

/** `sitemap.xml` with an `xhtml:link` alternate per language for every path. */
export function sitemapXml(origin: string, paths: readonly string[]): string {
	const entries = paths.flatMap((path) =>
		LOCALES.map((locale) => {
			const loc = `${origin}${localePath(path, locale.code)}`;
			const alternates = LOCALES.map(
				(l) =>
					`<xhtml:link rel="alternate" hreflang="${l.hreflang}" href="${escapeXml(`${origin}${localePath(path, l.code)}`)}"/>`
			).join('');
			return `<url><loc>${escapeXml(loc)}</loc>${alternates}</url>`;
		})
	);
	return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:xhtml="http://www.w3.org/1999/xhtml">${entries.join('')}</urlset>\n`;
}

export function robotsTxt(origin: string): string {
	return [
		'User-agent: *',
		'Allow: /',
		'Disallow: /admin',
		'Disallow: /api/',
		'Disallow: /auth/',
		'Disallow: /r/',
		'Disallow: /me',
		'Disallow: /en/me',
		`Sitemap: ${origin}/sitemap.xml`,
		''
	].join('\n');
}
