import { z } from 'zod';
import { isIctLocal } from '#lib/features/admin/format.js';

// The sponsor form: one schema for the browser (live, per field) and the action (authoritative
// shape; the service re-validates everything, the link included). The limits mirror
// `server/sponsors/validation.ts`, which the browser bundle may not import.

export const SPONSOR_TIERS = ['title', 'gold', 'silver', 'bronze'] as const;
export const SPONSOR_CURRENCIES = ['VND', 'USD', 'EUR'] as const;
export type SponsorCurrency = (typeof SPONSOR_CURRENCIES)[number];

export const NAME_MIN = 2;
export const NAME_MAX = 60;
export const BLURB_MAX = 140;
export const LINK_MAX = 512;
/** Smallest currency unit; the service's `AMOUNT_MAX`. */
export const AMOUNT_MAX = 1_000_000_000_000;
export const LOGO_MAX_BYTES = 1024 * 1024;

const minorDigits = (currency: SponsorCurrency): number => (currency === 'VND' ? 0 : 2);

export type AmountParse = { ok: true; minor: number | null } | { ok: false };

/**
 * What the admin typed (`1500000`, `1500.50`, `1500,5`) in a currency's smallest unit. Empty is
 * "no amount". VND has no minor unit, USD and EUR take at most two decimals.
 */
export function parseAmountInput(text: string, currency: SponsorCurrency): AmountParse {
	const value = text.trim().replace(/\s+/g, '');
	if (value === '') return { ok: true, minor: null };
	const pattern = currency === 'VND' ? /^\d+$/ : /^\d+(?:[.,]\d{1,2})?$/;
	if (!pattern.test(value)) return { ok: false };
	const [whole = '0', fraction = ''] = value.replace(',', '.').split('.');
	const digits = minorDigits(currency);
	const minor = Number(whole) * 10 ** digits + Number(fraction.padEnd(digits, '0') || 0);
	if (!Number.isSafeInteger(minor) || minor > AMOUNT_MAX) return { ok: false };
	return { ok: true, minor };
}

/** The amount as it is typed in a field: whole VND, or `1500.50`; '' for none. */
export function amountToInput(minor: number | null, currency: SponsorCurrency): string {
	if (minor === null) return '';
	return currency === 'VND' ? String(minor) : (minor / 100).toFixed(2);
}

export type SponsorFormMessages = {
	name: string;
	link: string;
	blurb: string;
	amount: string;
	amountRequired: string;
	window: string;
	windowOrder: string;
};

/** An ICT wall-clock `YYYY-MM-DDTHH:mm`, or nothing (a cleared picker is `undefined`, a post is ''). */
const windowField = (message: string) =>
	z
		.string()
		.refine((value) => value === '' || isIctLocal(value), message)
		.optional();

export const sponsorFormSchema = (m: SponsorFormMessages) =>
	z
		.object({
			name: z.string().trim().min(NAME_MIN, m.name).max(NAME_MAX, m.name),
			tier: z.enum(SPONSOR_TIERS),
			linkUrl: z
				.string()
				.trim()
				.max(LINK_MAX, m.link)
				.regex(/^https:\/\/\S+$/i, m.link),
			blurbVi: z.string().max(BLURB_MAX, m.blurb),
			blurbEn: z.string().max(BLURB_MAX, m.blurb),
			amount: z.string().trim().max(24, m.amount),
			currency: z.enum(SPONSOR_CURRENCIES),
			showAmount: z.boolean(),
			active: z.boolean(),
			startsAt: windowField(m.window),
			endsAt: windowField(m.window)
		})
		.superRefine((value, ctx) => {
			const parsed = parseAmountInput(value.amount, value.currency);
			if (!parsed.ok) ctx.addIssue({ code: 'custom', path: ['amount'], message: m.amount });
			if (value.showAmount && parsed.ok && parsed.minor === null) {
				ctx.addIssue({ code: 'custom', path: ['showAmount'], message: m.amountRequired });
			}
			const { startsAt = '', endsAt = '' } = value;
			if (startsAt !== '' && endsAt !== '' && endsAt <= startsAt) {
				ctx.addIssue({ code: 'custom', path: ['endsAt'], message: m.windowOrder });
			}
		});

export type SponsorFormValues = z.input<ReturnType<typeof sponsorFormSchema>>;

/** The ids of a saved order: the sponsors in the sequence on screen, none twice. */
export const reorderSchema = z.object({
	order: z.string().max(4096)
});

export const sponsorIdSchema = z.object({ id: z.string().trim().min(1).max(64) });
