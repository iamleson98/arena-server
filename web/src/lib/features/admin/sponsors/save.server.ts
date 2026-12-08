import { fail, type ActionFailure } from '@sveltejs/kit';
import { translate, type Locale, type TranslationKey } from '#lib/i18n/index.js';
import {
	parseAmountInput,
	sponsorFormSchema,
	type SponsorFormMessages
} from '#lib/schemas/admin-sponsors.js';
import { suiParseFormData } from '#lib/sui/form/kit.js';
import {
	MAX_UPLOAD_BYTES,
	MediaError,
	storeLogo,
	type StoredLogo
} from '#lib/server/sponsors/media.js';
import { SponsorError, type SponsorErrorCode } from '#lib/server/sponsors/service.js';
import type { SponsorInput } from '#lib/server/sponsors/validation.js';
import { ictLocalToUtcMs } from '../format.js';

type Failure = ActionFailure<{
	message?: string;
	errors?: Record<string, string[]>;
	values?: unknown;
}>;

const t = (lang: Locale, key: TranslationKey, params?: Record<string, string | number>) =>
	translate(lang, key, params);

export const sponsorMessages = (lang: Locale): SponsorFormMessages => ({
	name: t(lang, 'admin.sponsors.err.name'),
	link: t(lang, 'admin.sponsors.err.not_a_url'),
	blurb: t(lang, 'admin.sponsors.err.blurb'),
	amount: t(lang, 'admin.sponsors.err.amount'),
	amountRequired: t(lang, 'admin.sponsors.err.amount_required'),
	window: t(lang, 'admin.sponsors.err.window'),
	windowOrder: t(lang, 'admin.sponsors.err.window_order')
});

const ISSUE_KEYS: Record<string, TranslationKey> = {
	empty: 'admin.sponsors.err.empty',
	too_long: 'admin.sponsors.err.too_long',
	invalid_characters: 'admin.sponsors.err.invalid_characters',
	not_a_url: 'admin.sponsors.err.not_a_url',
	not_https: 'admin.sponsors.err.not_https',
	userinfo: 'admin.sponsors.err.userinfo',
	port: 'admin.sponsors.err.port',
	ip_literal: 'admin.sponsors.err.ip_literal',
	single_label_host: 'admin.sponsors.err.single_label_host',
	invalid_host: 'admin.sponsors.err.invalid_host',
	reserved_host: 'admin.sponsors.err.reserved_host',
	window_order: 'admin.sponsors.err.window_order',
	amount_required: 'admin.sponsors.err.amount_required'
};

/** The sentence for one service validation issue (its `message` is a code, never text to show). */
export function issueMessage(lang: Locale, issue: { path: string; message: string }): string {
	const key = ISSUE_KEYS[issue.message];
	if (key) return t(lang, key);
	if (/^min_\d+$/.test(issue.message) || /^max_\d+$/.test(issue.message)) {
		return t(
			lang,
			issue.path.startsWith('blurb') ? 'admin.sponsors.err.blurb' : 'admin.sponsors.err.name'
		);
	}
	return t(lang, 'admin.sponsors.err.invalid');
}

const MEDIA_KEYS: Record<MediaError['code'], TranslationKey> = {
	empty: 'admin.sponsors.logo.err.empty',
	too_large: 'admin.sponsors.logo.err.too_large',
	unsupported_type: 'admin.sponsors.logo.err.unsupported_type',
	animated: 'admin.sponsors.logo.err.animated',
	too_many_pixels: 'admin.sponsors.logo.err.too_many_pixels',
	invalid_image: 'admin.sponsors.logo.err.invalid_image',
	busy: 'admin.sponsors.logo.err.busy',
	timeout: 'admin.sponsors.logo.err.timeout'
};

export const mediaMessage = (lang: Locale, code: MediaError['code']): string =>
	t(lang, MEDIA_KEYS[code]);

/** What an action answers for a service refusal: field errors for `invalid`, one message otherwise. */
export function sponsorFailure(lang: Locale, error: SponsorError, values?: unknown): Failure {
	const messages: Record<Exclude<SponsorErrorCode, 'invalid'>, TranslationKey> = {
		not_found: 'admin.sponsors.err.not_found',
		has_stats: 'admin.sponsors.err.has_stats',
		bad_order: 'admin.sponsors.err.bad_order'
	};
	if (error.code === 'invalid') {
		const errors: Record<string, string[]> = {};
		for (const issue of error.issues)
			(errors[issue.path || ''] ??= []).push(issueMessage(lang, issue));
		return fail(400, { errors, values });
	}
	return fail(error.code === 'not_found' ? 404 : 400, {
		message: t(lang, messages[error.code]),
		values
	});
}

export type ParsedSponsor = {
	fields: Omit<SponsorInput, 'logo' | 'sortOrder'>;
	file: File | null;
};

/** The text fields through the shared schema, the amount and window converted, the file set aside. */
export function parseSponsorForm(
	form: FormData,
	lang: Locale
):
	| { ok: true; data: ParsedSponsor; values: Record<string, unknown> }
	| { ok: false; failure: Failure } {
	const parsed = suiParseFormData(sponsorFormSchema(sponsorMessages(lang)), form);
	if (!parsed.ok)
		return { ok: false, failure: fail(400, { errors: parsed.errors, values: parsed.values }) };
	const v = parsed.data;
	const amount = parseAmountInput(v.amount, v.currency);
	const startsAt = v.startsAt ? ictLocalToUtcMs(v.startsAt) : null;
	const endsAt = v.endsAt ? ictLocalToUtcMs(v.endsAt) : null;
	const file = form.get('logo');
	return {
		ok: true,
		data: {
			fields: {
				name: v.name,
				tier: v.tier,
				linkUrl: v.linkUrl,
				blurbVi: v.blurbVi,
				blurbEn: v.blurbEn,
				amount: amount.ok ? amount.minor : null,
				currency: v.currency,
				showAmount: v.showAmount,
				active: v.active,
				startsAt,
				endsAt
			},
			file: file instanceof File && file.size > 0 ? file : null
		},
		values: parsed.values
	};
}

/**
 * Re-encodes and stores an uploaded logo (`server/sponsors/media`). Nothing of the upload survives:
 * the stored file is a fresh PNG or lossless WebP, and its size is what the form then shows.
 */
export async function storeUpload(
	file: File | null,
	lang: Locale,
	values: unknown
): Promise<{ ok: true; stored: StoredLogo | null } | { ok: false; failure: Failure }> {
	if (file === null) return { ok: true, stored: null };
	try {
		if (file.size > MAX_UPLOAD_BYTES) throw new MediaError('too_large');
		return { ok: true, stored: await storeLogo(new Uint8Array(await file.arrayBuffer())) };
	} catch (error) {
		if (!(error instanceof MediaError)) throw error;
		return {
			ok: false,
			failure: fail(400, { errors: { logo: [mediaMessage(lang, error.code)] }, values })
		};
	}
}
