import { DEFAULT_LOCALE, isLocale, type Locale } from '../../../i18n/locales.ts';

/**
 * The language of an admin page. `/admin/**` sits outside the `[[lang]]` routes (it is never
 * cached or indexed), so the language is `?lang=en` or `?lang=vi`, Vietnamese by default.
 */
export const adminPageLang = (url: { searchParams: URLSearchParams }): Locale => {
	const raw = url.searchParams.get('lang');
	return isLocale(raw) ? raw : DEFAULT_LOCALE;
};
