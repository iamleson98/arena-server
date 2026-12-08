import type { Locale, TranslationKey } from '#lib/i18n/index.js';

const tag = (locale: Locale): string => (locale === 'vi' ? 'vi-VN' : 'en-US');

/** Season points: up to two decimals, no trailing zeros ("121.5", "93.25", "25"). */
export function formatPoints(points: number, locale: Locale): string {
	return new Intl.NumberFormat(tag(locale), { maximumFractionDigits: 2 }).format(points);
}

export const formatInt = (value: number, locale: Locale): string =>
	new Intl.NumberFormat(tag(locale), { maximumFractionDigits: 0 }).format(value);

/** "Thứ Bảy, 20:00" / "Sat, 8:00 PM" in the viewer's zone. */
export function formatWhen(ms: number, locale: Locale): string {
	return new Intl.DateTimeFormat(tag(locale), {
		weekday: 'short',
		day: 'numeric',
		month: 'short',
		hour: '2-digit',
		minute: '2-digit'
	}).format(ms);
}

export function formatDate(ms: number, locale: Locale): string {
	return new Intl.DateTimeFormat(tag(locale), {
		day: 'numeric',
		month: 'short',
		year: 'numeric'
	}).format(ms);
}

/** A money amount: VND has no minor unit, USD and EUR keep theirs (amounts are in minor units). */
export function formatMoney(amount: number, currency: string, locale: Locale): string {
	const minor = currency === 'VND' ? 0 : 2;
	return new Intl.NumberFormat(tag(locale), {
		style: 'currency',
		currency,
		minimumFractionDigits: minor,
		maximumFractionDigits: minor
	}).format(currency === 'VND' ? amount : amount / 100);
}

/** One or two letters for the avatar disc: the first letters of the first two words, else two. */
export function initials(username: string): string {
	const words = username.split(/[\s_.-]+/).filter(Boolean);
	const letters =
		words.length >= 2 ? `${words[0]![0]}${words[1]![0]}` : (words[0] ?? '?').slice(0, 2);
	return letters.toUpperCase();
}

/** A stable hue (0-359) for a user id: the same player always gets the same disc. */
export function hueOf(userId: string): number {
	let hash = 0;
	for (let i = 0; i < userId.length; i++) hash = (hash * 31 + userId.charCodeAt(i)) >>> 0;
	return hash % 360;
}

export const avatarGradient = (userId: string): string => {
	const hue = hueOf(userId);
	return `linear-gradient(135deg, hsl(${hue} 62% 42%), hsl(${(hue + 40) % 360} 62% 30%))`;
};

/** `3+2` -> a label like "3+2" is kept; perf names are translated by the caller. */
export const clockParts = (clock: string): { limit: string; increment: string } => {
	const [limit = '', increment = '0'] = clock.split('+');
	return { limit, increment };
};

/** Clock minutes for display: `180+2` seconds become `3+2`. */
export function clockLabel(clock: string): string {
	const { limit, increment } = clockParts(clock);
	const seconds = Number(limit);
	if (!Number.isFinite(seconds) || seconds <= 0) return clock;
	const minutes = seconds / 60;
	return `${Number.isInteger(minutes) ? minutes : minutes.toFixed(1)}+${increment}`;
}

/** The translation key of a Lichess perf name; unknown perfs fall back to the raw name. */
export const PERF_KEYS: Record<string, TranslationKey> = {
	ultraBullet: 'site.perf.ultraBullet',
	bullet: 'site.perf.bullet',
	blitz: 'site.perf.blitz',
	rapid: 'site.perf.rapid',
	classical: 'site.perf.classical'
};
