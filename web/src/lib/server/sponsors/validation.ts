import { isIP } from 'node:net';
import { domainToUnicode } from 'node:url';
import { z } from 'zod';
import { SPONSOR_TIERS } from '../db/schema.ts';

export const NAME_MIN = 2;
export const NAME_MAX = 60;
export const BLURB_MAX = 140;
export const LINK_MAX = 512;
export const SORT_ORDER_MAX = 10_000;
export const AMOUNT_MAX = 1_000_000_000_000;
export const CURRENCIES = ['VND', 'USD', 'EUR'] as const;
export type Currency = (typeof CURRENCIES)[number];
/** Windows outside 2000..2100 are typos (seconds instead of ms, a year off by a century). */
const WINDOW_MIN = Date.UTC(2000, 0, 1);
const WINDOW_MAX = Date.UTC(2100, 0, 1);

// eslint-disable-next-line no-control-regex -- rejects control characters in text and links
const CONTROL_OR_SPACE = /[\u0000- \u007f-\u009f\u2028\u2029]/;
// eslint-disable-next-line no-control-regex -- rejects control characters in text fields
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;
/** Names that can never be a public site; matched against the last label of the host. */
const RESERVED_TLDS = new Set([
	'localhost',
	'local',
	'localdomain',
	'internal',
	'intranet',
	'lan',
	'home',
	'corp',
	'test',
	'example',
	'invalid',
	'onion',
	'arpa'
]);
const LABEL = /^(?:xn--)?[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;
const TLD = /^(?:xn--[a-z0-9-]+|[a-z]{2,63})$/;

export type LinkCheck =
	| {
			ok: true;
			/** The normalised https URL that is stored and redirected to. */
			href: string;
			/** ASCII (punycode) host, as the browser will connect to it. */
			host: string;
			/** The same host decoded for display, so the admin preview shows what a lookalike really is. */
			displayHost: string;
			/** True when any label is punycode: the preview must warn about lookalike characters. */
			idn: boolean;
	  }
	| { ok: false; reason: string };

/**
 * A sponsor link: `https` only, no userinfo, no port, no fragment, a registered-looking host
 * (no IP literal, no `localhost`, no single label, no reserved suffix), at most 512 characters.
 */
export function checkLinkUrl(input: string): LinkCheck {
	const text = input.trim();
	if (text.length === 0) return { ok: false, reason: 'empty' };
	if (text.length > LINK_MAX) return { ok: false, reason: 'too_long' };
	if (CONTROL_OR_SPACE.test(text)) return { ok: false, reason: 'invalid_characters' };
	let url: URL;
	try {
		url = new URL(text);
	} catch {
		return { ok: false, reason: 'not_a_url' };
	}
	if (url.protocol !== 'https:') return { ok: false, reason: 'not_https' };
	if (url.username !== '' || url.password !== '') return { ok: false, reason: 'userinfo' };
	if (url.port !== '') return { ok: false, reason: 'port' };
	const host = url.hostname.toLowerCase().replace(/\.$/, '');
	if (host.startsWith('[') || isIP(host) !== 0) return { ok: false, reason: 'ip_literal' };
	const labels = host.split('.');
	if (labels.length < 2) return { ok: false, reason: 'single_label_host' };
	if (labels.some((label) => label.length > 63 || !LABEL.test(label)))
		return { ok: false, reason: 'invalid_host' };
	const tld = labels[labels.length - 1];
	if (!TLD.test(tld)) return { ok: false, reason: 'invalid_host' };
	if (RESERVED_TLDS.has(tld)) return { ok: false, reason: 'reserved_host' };
	url.hash = '';
	url.hostname = host;
	const href = url.href;
	if (href.length > LINK_MAX) return { ok: false, reason: 'too_long' };
	return {
		ok: true,
		href,
		host,
		displayHost: domainToUnicode(host) || host,
		idn: labels.some((label) => label.startsWith('xn--'))
	};
}

const codePoints = (value: string): number => [...value].length;

const text = (min: number, max: number) =>
	z
		.string()
		.transform((value) => value.normalize('NFC').trim())
		.refine((value) => !CONTROL.test(value), 'invalid_characters')
		.refine((value) => codePoints(value) >= min, `min_${min}`)
		.refine((value) => codePoints(value) <= max, `max_${max}`);

const link = z
	.string()
	.max(LINK_MAX * 2)
	.transform((value, ctx) => {
		const checked = checkLinkUrl(value);
		if (!checked.ok) {
			ctx.addIssue({ code: 'custom', message: checked.reason });
			return z.NEVER;
		}
		return checked.href;
	});

const windowMs = z.number().int().min(WINDOW_MIN).max(WINDOW_MAX).nullable();

const logo = z.object({
	hash: z.string().regex(/^[a-f0-9]{64}$/),
	ext: z.enum(['png', 'webp'])
});

const fields = {
	name: text(NAME_MIN, NAME_MAX),
	tier: z.enum(SPONSOR_TIERS),
	blurbVi: text(0, BLURB_MAX),
	blurbEn: text(0, BLURB_MAX),
	linkUrl: link,
	startsAt: windowMs,
	endsAt: windowMs,
	sortOrder: z.number().int().min(0).max(SORT_ORDER_MAX),
	active: z.boolean(),
	logo: logo.nullable(),
	/** Smallest currency unit (VND has none); optional and private unless `showAmount`. */
	amount: z.number().int().min(0).max(AMOUNT_MAX).nullable(),
	currency: z.enum(CURRENCIES),
	showAmount: z.boolean()
};

const windowIsSane = (value: { startsAt?: number | null; endsAt?: number | null }) =>
	value.startsAt == null || value.endsAt == null || value.endsAt > value.startsAt;
const WINDOW_ISSUE = { message: 'window_order', path: ['endsAt'] };
const amountIsPresentWhenShown = (value: { amount?: number | null; showAmount?: boolean }) =>
	value.showAmount !== true || (value.amount !== null && value.amount !== undefined);
const AMOUNT_ISSUE = { message: 'amount_required', path: ['showAmount'] };

export const sponsorInputSchema = z
	.object({
		...fields,
		blurbVi: fields.blurbVi.default(''),
		blurbEn: fields.blurbEn.default(''),
		startsAt: fields.startsAt.default(null),
		endsAt: fields.endsAt.default(null),
		sortOrder: fields.sortOrder.default(0),
		active: fields.active.default(true),
		logo: fields.logo.default(null),
		amount: fields.amount.default(null),
		currency: fields.currency.default('VND'),
		showAmount: fields.showAmount.default(false)
	})
	.strict()
	.refine(windowIsSane, WINDOW_ISSUE)
	.refine(amountIsPresentWhenShown, AMOUNT_ISSUE);

/** A partial update: only the fields that are present change. */
export const sponsorPatchSchema = z
	.object(fields)
	.partial()
	.strict()
	.refine(windowIsSane, WINDOW_ISSUE)
	.refine((value) => value.amount !== null || value.showAmount !== true, AMOUNT_ISSUE);

export type SponsorInput = z.input<typeof sponsorInputSchema>;
export type SponsorFields = z.output<typeof sponsorInputSchema>;
export type SponsorPatch = z.input<typeof sponsorPatchSchema>;

/** `1.500.000 ₫` (vi) or `₫1,500,000` (en): VND has no minor unit, USD and EUR keep theirs. */
export function formatMoney(amount: number, currency: Currency, locale: 'vi' | 'en'): string {
	const tag = locale === 'vi' ? 'vi-VN' : 'en-US';
	const minor = currency === 'VND' ? 0 : 2;
	return new Intl.NumberFormat(tag, {
		style: 'currency',
		currency,
		minimumFractionDigits: minor,
		maximumFractionDigits: minor
	}).format(currency === 'VND' ? amount : amount / 100);
}
