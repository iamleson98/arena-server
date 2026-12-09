import { PERF_NAMES } from '../arena/types.ts';
import type { Db } from '../db/connection.ts';
import { LOCALES, localePath } from '../../i18n/locales.ts';

const STATIC_PATHS = ['/', '/standings', '/sponsors', '/rules'] as const;

const escapeXml = (text: string): string =>
	text
		.replaceAll('&', '&amp;')
		.replaceAll('<', '&lt;')
		.replaceAll('>', '&gt;')
		.replaceAll('"', '&quot;');

/** Every public path (without a language prefix): the fixed pages, leaderboards and player profiles. */
export function publicPaths(db: Db): string[] {
	const players = db.$client
		.prepare(
			`SELECT u.display_name AS name FROM user u
			 WHERE u.disabled = 0
			   AND (EXISTS (SELECT 1 FROM game_side s WHERE s.user_id = u.id AND s.listed = 1)
			     OR EXISTS (SELECT 1 FROM trophy t WHERE t.user_id = u.id AND t.revoked_at IS NULL))
			 ORDER BY u.id LIMIT 5000`
		)
		.all() as { name: string }[];
	return [
		...STATIC_PATHS,
		...PERF_NAMES.map((perf) => `/leaderboard/${perf}`),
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
