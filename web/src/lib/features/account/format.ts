import { localeInfo, type Locale } from '#lib/i18n/locales.js';

/** The organizer's zone: deadlines in the rules are stated in Indochina Time. */
export const ICT_ZONE = 'Asia/Ho_Chi_Minh';

const stamp = (ms: number, locale: Locale, timeZone: string, withTime: boolean): string =>
	new Intl.DateTimeFormat(localeInfo(locale).intl, {
		dateStyle: 'medium',
		...(withTime ? { timeStyle: 'short' } : {}),
		timeZone
	}).format(ms);

/** A date in Indochina Time: the same on the server and in every browser, so it hydrates cleanly. */
export const formatDateIct = (ms: number, locale: Locale): string =>
	stamp(ms, locale, ICT_ZONE, false);

export const formatDateTimeIct = (ms: number, locale: Locale): string =>
	stamp(ms, locale, ICT_ZONE, true);

/** The same instant in the viewer's own zone (browser only: never render it on the server). */
export function formatDateTimeLocal(ms: number, locale: Locale): { text: string; zone: string } {
	const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
	return { text: stamp(ms, locale, zone, true), zone };
}

export interface Parts {
	days: number;
	hours: number;
	minutes: number;
	seconds: number;
}

/** A remaining time split into days, hours, minutes and seconds (never negative). */
export function splitDuration(ms: number): Parts {
	const total = Math.max(0, Math.floor(ms / 1000));
	return {
		days: Math.floor(total / 86_400),
		hours: Math.floor((total % 86_400) / 3600),
		minutes: Math.floor((total % 3600) / 60),
		seconds: total % 60
	};
}
