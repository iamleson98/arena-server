import { defineParams } from '@sveltejs/kit/params';
import { PREFIXED_LOCALES, isLocale } from './lib/i18n/locales.ts';

export const params = defineParams({
	/** The optional `[[lang=lang]]` segment: languages under a prefix ('en'); Vietnamese has none. */
	lang: (param: string) =>
		isLocale(param) && PREFIXED_LOCALES.includes(param) ? param : undefined
});
