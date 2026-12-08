/**
 * The site's languages: the one list the i18n helpers, the route matcher (src/params.ts),
 * the html `lang` attribute and the language switch read. Vietnamese sits at the root,
 * English under `/en` (DECISIONS D-25); no cookie, no Accept-Language.
 */
export const LOCALES = [
	{ code: 'vi', hreflang: 'vi', intl: 'vi-VN', prefix: '', name: 'Tiếng Việt' },
	{ code: 'en', hreflang: 'en', intl: 'en-US', prefix: 'en', name: 'English' }
] as const;

export type Locale = (typeof LOCALES)[number]['code'];
type LocaleInfo = (typeof LOCALES)[number];

export const DEFAULT_LOCALE: Locale = 'vi';

/** The languages whose pages live under a URL prefix (everything but the default). */
export const PREFIXED_LOCALES: readonly Locale[] = LOCALES.filter((l) => l.prefix).map(
	(l) => l.code
);

export function isLocale(value: unknown): value is Locale {
	return LOCALES.some((l) => l.code === value);
}

export function localeInfo(locale: Locale): LocaleInfo {
	return LOCALES.find((l) => l.code === locale) ?? LOCALES[0];
}

/** `localePath('/standings', 'en')` is `/en/standings`; the default language keeps the bare path. */
export function localePath(path: string, locale: Locale): string {
	const { prefix } = localeInfo(locale);
	if (!prefix) return path;
	if (path === '/') return `/${prefix}`;
	return `/${prefix}${path}`;
}

/** A pathname split into the page's own path (no prefix) and the language of its prefix. */
export function splitLocalePath(pathname: string): { path: string; locale: Locale } {
	const match = /^\/([^/]+)(\/.*)?$/.exec(pathname);
	const found = match && LOCALES.find((l) => l.prefix && l.prefix === match[1]);
	return found
		? { path: match?.[2] ?? '/', locale: found.code }
		: { path: pathname, locale: DEFAULT_LOCALE };
}
