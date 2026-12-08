import { fail, type RequestEvent } from '@sveltejs/kit';
import { parseRules, type Block } from '#lib/features/rules/markdown.js';
import { translate } from '#lib/i18n/index.js';
import { DEFAULT_LOCALE, isLocale, type Locale } from '#lib/i18n/locales.js';
import { rulesAcceptSchema } from '#lib/schemas/play.js';
import { safeReturnTo } from '#lib/server/auth/index.js';
import { createRateLimiter } from '#lib/server/auth/rate-limit.js';
import { db } from '#lib/server/db/index.js';
import { acceptPlatformRules, getCurrentRules } from '#lib/server/participation/index.js';
import { suiParseFormData } from '#lib/sui/form/kit.js';

// `/play/rules`: where a player refused a ticket for `rules_not_accepted` accepts the rules in
// force. The page is the same for everyone (the rules text), so its HTML stays anonymous; only
// the accept action reads the session (the hook already refused a foreign Origin).

/** Per user: a few attempts, then one every ten seconds. */
export const rulesAcceptLimits = {
	user: createRateLimiter({ capacity: 5, refillPerSecond: 0.1 })
} as const;

type Event = Pick<RequestEvent, 'locals' | 'request' | 'params'>;

export type RulesAcceptError = 'invalid_input' | 'unauthenticated' | 'rate_limited' | 'not_current';

export type RulesAcceptPage = {
	rules: { version: string; effectiveAt: number; blocks: Block[] } | null;
	/** A safe same-origin path to go back to (the page the refusal was shown on). */
	returnTo: string | null;
};

const localeOf = (params: Partial<Record<string, string>>): Locale =>
	isLocale(params.lang) ? params.lang : DEFAULT_LOCALE;

export function loadRulesAcceptance(
	event: Pick<RequestEvent, 'params' | 'url'>,
	now: number = Date.now()
): RulesAcceptPage {
	const current = getCurrentRules(db(), now);
	const raw = event.url.searchParams.get('returnTo');
	return {
		rules: current && {
			version: current.version,
			effectiveAt: current.effectiveAt,
			blocks: parseRules(localeOf(event.params) === 'en' ? current.textEn : current.textVi)
		},
		returnTo: raw === null ? null : safeReturnTo(raw)
	};
}

const STATUS: Record<RulesAcceptError, number> = {
	invalid_input: 400,
	unauthenticated: 401,
	rate_limited: 429,
	not_current: 409
};

/** The accept action: the version that was shown must still be the one in force. */
export async function acceptRulesAction(event: Event) {
	const locale = localeOf(event.params);
	const refuse = (code: RulesAcceptError, errors?: Record<string, string[]>) =>
		fail(STATUS[code], {
			code,
			errors: errors ?? { '': [translate(locale, `play.rules.err.${code}`)] }
		});
	const parsed = suiParseFormData(
		rulesAcceptSchema({ accept: translate(locale, 'play.rules.acceptRequired') }),
		await event.request.formData()
	);
	if (!parsed.ok) return refuse('invalid_input', parsed.errors);
	const { user } = event.locals;
	if (!user) return refuse('unauthenticated');
	const now = Date.now();
	if (!rulesAcceptLimits.user.take(String(user.id), now).ok) return refuse('rate_limited');
	const result = acceptPlatformRules(db(), user.id, parsed.data.rulesVersion, now);
	if (!result.ok)
		return refuse(result.error === 'not_current' ? 'not_current' : 'unauthenticated');
	return { ok: true as const };
}
