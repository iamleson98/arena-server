import { defineParams } from '@sveltejs/kit/params';
import { isPerfSlug } from './lib/features/ratings/perfs.ts';
import { PREFIXED_LOCALES, isLocale } from './lib/i18n/locales.ts';

export const params = defineParams({
	/** The optional `[[lang=lang]]` segment: languages under a prefix ('en'); Vietnamese has none. */
	lang: (param: string) =>
		isLocale(param) && PREFIXED_LOCALES.includes(param) ? param : undefined,
	/** `/leaderboard/[perf=perf]`: one of arena's perf names. */
	perf: (param: string) => (isPerfSlug(param) ? param : undefined)
});
