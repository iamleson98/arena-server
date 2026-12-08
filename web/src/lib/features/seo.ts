import { LOCALES, localePath, type Locale } from '#lib/i18n/locales.js';

// Canonical and alternate addresses plus JSON-LD for the public pages. Pure: the page passes its
// origin and path (without the language prefix).

export interface Alternate {
	hreflang: string;
	href: string;
}

export const canonicalUrl = (origin: string, path: string, locale: Locale): string =>
	`${origin}${localePath(path, locale)}`;

export const alternates = (origin: string, path: string): Alternate[] => [
	...LOCALES.map((l) => ({ hreflang: l.hreflang, href: canonicalUrl(origin, path, l.code) })),
	{ hreflang: 'x-default', href: canonicalUrl(origin, path, 'vi') }
];

/**
 * JSON for a `<script type="application/ld+json">`: the characters that could end the element or
 * be read as markup are written as escapes, so the text needs no further escaping.
 */
export const jsonLdText = (value: unknown): string =>
	JSON.stringify(value)
		.replaceAll('<', '\\u003c')
		.replaceAll('>', '\\u003e')
		.replaceAll('&', '\\u0026');

export interface Crumb {
	name: string;
	path: string;
}

export const breadcrumbs = (origin: string, locale: Locale, crumbs: Crumb[]) => ({
	'@context': 'https://schema.org',
	'@type': 'BreadcrumbList',
	itemListElement: crumbs.map((crumb, i) => ({
		'@type': 'ListItem',
		position: i + 1,
		name: crumb.name,
		item: canonicalUrl(origin, crumb.path, locale)
	}))
});

export const seasonEvent = (input: {
	origin: string;
	locale: Locale;
	name: string;
	description: string;
	startsAt: number;
	endsAt: number;
	organizer: string;
}) => ({
	'@context': 'https://schema.org',
	'@type': 'SportsEvent',
	name: input.name,
	description: input.description,
	sport: 'Chess',
	startDate: new Date(input.startsAt).toISOString(),
	endDate: new Date(input.endsAt).toISOString(),
	eventAttendanceMode: 'https://schema.org/OnlineEventAttendanceMode',
	eventStatus: 'https://schema.org/EventScheduled',
	location: { '@type': 'VirtualLocation', url: 'https://lichess.org' },
	organizer: { '@type': 'Organization', name: input.organizer, url: input.origin },
	url: canonicalUrl(input.origin, '/', input.locale)
});
