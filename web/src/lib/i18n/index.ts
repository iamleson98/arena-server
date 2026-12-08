import { getContext, setContext } from 'svelte';
import type { TranslationKey } from './keys.ts';
import { DEFAULT_LOCALE, localePath, type Locale } from './locales.ts';

export type { Locale, TranslationKey };
export type TranslationParams = Record<string, string | number>;

// The dictionaries are large, so the browser downloads only the language it shows, and the
// admin console's strings only under /admin (`loadDictionary`, called by the layouts' universal
// loads before anything renders). The server (and tests) register everything once, at import.
type Dictionary = Record<TranslationKey, string>;
const DICTIONARIES: Partial<Record<Locale, Partial<Dictionary>>> = {};

export type DictionaryArea = 'public' | 'admin';

/** Loads and merges one language's strings of an area; safe to call again. */
export async function loadDictionary(
	locale: Locale,
	area: DictionaryArea = 'public'
): Promise<void> {
	const part: Partial<Dictionary> =
		locale === 'vi'
			? area === 'public'
				? (await import('./locales/public.vi.ts')).publicVi
				: (await import('./locales/admin.all.vi.ts')).adminAllVi
			: area === 'public'
				? (await import('./locales/public.en.ts')).publicEn
				: (await import('./locales/admin.all.en.ts')).adminAllEn;
	DICTIONARIES[locale] = { ...DICTIONARIES[locale], ...part };
}

if (import.meta.env.SSR) {
	await Promise.all(
		(['vi', 'en'] as const).flatMap((locale) => [
			loadDictionary(locale, 'public'),
			loadDictionary(locale, 'admin')
		])
	);
}

/** Looks a key up in a language, falling back to Vietnamese, then to the key; fills `{name}`. */
export function translate(locale: Locale, key: TranslationKey, params?: TranslationParams): string {
	const text = DICTIONARIES[locale]?.[key] ?? DICTIONARIES[DEFAULT_LOCALE]?.[key] ?? key;
	return params
		? text.replace(/\{(\w+)\}/g, (whole, name: string) =>
				name in params ? String(params[name]) : whole
			)
		: text;
}

export type I18n = {
	readonly locale: Locale;
	t: (key: TranslationKey, params?: TranslationParams) => string;
	/** The address of a page (path without prefix) in the language being shown. */
	localized: (path: string) => string;
};

// The language belongs to the request, so it travels in the component context and never in a
// module-level store (concurrent server renders would share it).
const KEY = Symbol('arena-i18n');

/** Root layout: provide the language of the page; `locale` is read on every access. */
export function setI18n(locale: () => Locale): I18n {
	const i18n: I18n = {
		get locale() {
			return locale();
		},
		t: (key, params) => translate(locale(), key, params),
		localized: (path) => localePath(path, locale())
	};
	setContext(KEY, i18n);
	return i18n;
}

export function useI18n(): I18n {
	return getContext<I18n>(KEY);
}
