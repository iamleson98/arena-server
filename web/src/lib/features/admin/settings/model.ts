import type { Locale } from '#lib/i18n/index.js';

/** A file size as KB, MB or GB with one decimal ("12,4 MB"). */
export function formatBytes(bytes: number, locale: Locale): string {
	const units = ['B', 'KB', 'MB', 'GB', 'TB'];
	let value = Math.max(0, bytes);
	let unit = 0;
	while (value >= 1024 && unit < units.length - 1) {
		value /= 1024;
		unit += 1;
	}
	const text = new Intl.NumberFormat(locale === 'vi' ? 'vi-VN' : 'en-US', {
		maximumFractionDigits: unit === 0 ? 0 : 1
	}).format(value);
	return `${text} ${units[unit]}`;
}
