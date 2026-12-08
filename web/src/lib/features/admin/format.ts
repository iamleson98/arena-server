import type { Locale } from '#lib/i18n/index.js';

// Display helpers shared by the admin pages. Everything is stored and sent as UTC ms; the admins
// work in Vietnam, so the console shows (and the pickers take) Indochina Time, UTC+7, whatever
// zone the device is in.

export const ICT_ZONE = 'Asia/Ho_Chi_Minh';
const ICT_OFFSET_MS = 7 * 3_600_000;
const LOCAL = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/;

const tag = (locale: Locale): string => (locale === 'vi' ? 'vi-VN' : 'en-US');

/** `18/11/2026, 14:30` in ICT. */
export function formatIct(ms: number, locale: Locale): string {
	return new Intl.DateTimeFormat(tag(locale), {
		timeZone: ICT_ZONE,
		day: '2-digit',
		month: '2-digit',
		year: 'numeric',
		hour: '2-digit',
		minute: '2-digit',
		hourCycle: 'h23'
	}).format(ms);
}

/** `YYYY-MM-DDTHH:mm` as read on an ICT clock (a picker's value) to UTC ms; null if it is not one. */
export function ictLocalToUtcMs(local: string): number | null {
	const match = LOCAL.exec(local.trim());
	if (!match) return null;
	const [year, month, day, hour, minute] = match.slice(1).map(Number) as [
		number,
		number,
		number,
		number,
		number
	];
	const asUtc = Date.UTC(year, month - 1, day, hour, minute);
	const check = new Date(asUtc);
	if (
		check.getUTCFullYear() !== year ||
		check.getUTCMonth() !== month - 1 ||
		check.getUTCDate() !== day ||
		hour > 23 ||
		minute > 59
	) {
		return null;
	}
	return asUtc - ICT_OFFSET_MS;
}

/** UTC ms to the ICT wall clock a picker shows (`YYYY-MM-DDTHH:mm`); '' for no value. */
export function utcMsToIctLocal(ms: number | null | undefined): string {
	if (ms === null || ms === undefined) return '';
	return new Date(ms + ICT_OFFSET_MS).toISOString().slice(0, 16);
}

export const isIctLocal = (value: string): boolean => ictLocalToUtcMs(value) !== null;

export type Span = { value: number; unit: 's' | 'm' | 'h' | 'd' };

/** A duration as one number and one unit ("45 s", "12 m", "3 h", "2 d"). */
export function spanOf(ms: number): Span {
	const seconds = Math.max(0, Math.round(ms / 1000));
	if (seconds < 60) return { value: seconds, unit: 's' };
	const minutes = Math.round(seconds / 60);
	if (minutes < 60) return { value: minutes, unit: 'm' };
	const hours = Math.round(minutes / 60);
	if (hours < 48) return { value: hours, unit: 'h' };
	return { value: Math.round(hours / 24), unit: 'd' };
}

/** `m:ss`: the clock of the step-up chip. */
export function formatClock(ms: number): string {
	const total = Math.max(0, Math.ceil(ms / 1000));
	const minutes = Math.floor(total / 60);
	const seconds = total % 60;
	return `${minutes}:${String(seconds).padStart(2, '0')}`;
}

/** Milliseconds a step-up still counts: 0 when there is none or it ran out. */
export const stepUpRemaining = (until: number | null, now: number): number =>
	until === null ? 0 : Math.max(0, until - now);

/** `?lang=en` for English, nothing for Vietnamese (the default): the language of an admin URL. */
export const langQuery = (lang: Locale): string => (lang === 'vi' ? '' : '?lang=en');

/** An admin path in a language, keeping any query already on it. */
export function adminHref(path: string, lang: Locale): string {
	if (lang === 'vi') return path;
	return `${path}${path.includes('?') ? '&' : '?'}lang=en`;
}

/** A form action URL (`?/name`) that keeps the page's language for the server's messages. */
export const actionUrl = (name: string, lang: Locale): string =>
	`?/${name}${lang === 'vi' ? '' : '&lang=en'}`;
