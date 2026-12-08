import type { Tone } from '#lib/features/admin/tone.js';
import type { Locale, TranslationKey } from '#lib/i18n/index.js';
import type { PublicSponsor, PublicSponsors } from '#lib/server/sponsors/service.js';
import type { SponsorCurrency } from '#lib/schemas/admin-sponsors.js';
import { ictLocalToUtcMs, utcMsToIctLocal } from '../format.js';

export const TIER_KEYS = {
	title: 'admin.tier.title',
	gold: 'admin.tier.gold',
	silver: 'admin.tier.silver',
	bronze: 'admin.tier.bronze'
} as const satisfies Record<PublicSponsor['tier'], TranslationKey>;

export type SponsorStatus = 'live' | 'scheduled' | 'expired' | 'inactive';

export const statusView = (status: SponsorStatus): { tone: Tone; label: TranslationKey } => {
	switch (status) {
		case 'live':
			return { tone: 'ok', label: 'admin.sponsors.status.live' };
		case 'scheduled':
			return { tone: 'warn', label: 'admin.sponsors.status.scheduled' };
		case 'expired':
			return { tone: 'muted', label: 'admin.sponsors.status.expired' };
		default:
			return { tone: 'muted', label: 'admin.sponsors.status.inactive' };
	}
};

/** Clicks over estimated views as a percentage with one decimal; null before any view. */
export function clickRate(clicks: number, impressions: number): number | null {
	if (impressions <= 0) return null;
	return Math.round((clicks / impressions) * 1000) / 10;
}

/** Moves the id at `from` to `to` (clamped); the same list when nothing moves. */
export function moveId(ids: readonly string[], from: number, to: number): string[] {
	const next = [...ids];
	const target = Math.max(0, Math.min(next.length - 1, to));
	if (from < 0 || from >= next.length || target === from) return next;
	const [moved] = next.splice(from, 1);
	next.splice(target, 0, moved!);
	return next;
}

export const sameOrder = (a: readonly string[], b: readonly string[]): boolean =>
	a.length === b.length && a.every((id, index) => id === b[index]);

export type PreviewInput = {
	name: string;
	tier: PublicSponsor['tier'];
	blurbVi: string;
	blurbEn: string;
	logoUrl: string | null;
	amountMinor: number | null;
	currency: SponsorCurrency;
	showAmount: boolean;
};

/** The public shape of one sponsor, exactly as `/api/sponsors` would give it (an amount only when shown). */
export function previewSponsors(input: PreviewInput): PublicSponsors {
	const empty: PublicSponsors = { title: [], gold: [], silver: [], bronze: [] };
	const sponsor: PublicSponsor = {
		id: 'preview',
		name: input.name.trim() || '...',
		tier: input.tier,
		blurbVi: input.blurbVi.trim(),
		blurbEn: input.blurbEn.trim(),
		logoUrl: input.logoUrl,
		href: '#',
		...(input.showAmount && input.amountMinor !== null
			? { amount: input.amountMinor, currency: input.currency }
			: {})
	};
	empty[input.tier].push(sponsor);
	return empty;
}

/** UTC ms (or null) of a window field as the form carries it (ICT wall clock). */
export const windowToMs = (value: string | undefined): number | null =>
	value === undefined || value === '' ? null : ictLocalToUtcMs(value);
export const windowToField = utcMsToIctLocal;

export const localeTag = (locale: Locale): string => (locale === 'vi' ? 'vi-VN' : 'en-US');
