import { DEFAULT_LOCALE, isLocale, type Locale } from '#lib/i18n/locales.js';
import { translate, type TranslationKey } from '#lib/i18n/index.js';

/** What a failed admin request carries: SvelteKit's error body or a failure's data. */
export type AdminErrorBody = {
	code?: string;
	retryAfterSeconds?: number | null;
	permanent?: boolean;
	/** The enrolment page's two steps word a wrong code differently. */
	phase?: string;
};

const KEYS: Record<string, TranslationKey> = {
	code_required: 'admin.stepUp.error.code_required',
	invalid_code: 'admin.stepUp.error.invalid_code',
	locked: 'admin.stepUp.error.locked',
	rate_limited: 'admin.stepUp.error.rate_limited',
	not_enrolled: 'admin.stepUp.error.not_enrolled',
	already_enrolled: 'admin.stepUp.error.already_enrolled',
	expired: 'admin.stepUp.error.expired',
	session_gone: 'admin.stepUp.error.session_gone',
	unavailable: 'admin.stepUp.error.unavailable',
	bad_request: 'admin.stepUp.error.bad_request',
	step_up_required: 'admin.stepUp.error.step_up_required',
	unauthenticated: 'admin.auth.error.unauthenticated',
	forbidden: 'admin.auth.error.forbidden'
};

/** The localised sentence for an admin error code (a locked account says for how long). */
export function adminErrorMessage(locale: Locale, body: AdminErrorBody): string {
	const seconds = body.retryAfterSeconds ?? 0;
	if (body.code === 'locked' && body.permanent) {
		return translate(locale, 'admin.stepUp.error.locked_permanent');
	}
	if (body.code === 'invalid_code' && body.phase === 'begin') {
		return translate(locale, 'admin.enrol.error.cliCode');
	}
	if (body.code === 'invalid_code' && body.phase === 'complete') {
		return translate(locale, 'admin.enrol.error.firstCode');
	}
	const key = (body.code !== undefined && KEYS[body.code]) || 'admin.auth.error.generic';
	return translate(locale, key, {
		minutes: Math.max(1, Math.ceil(seconds / 60)),
		seconds
	});
}

/**
 * The language of an admin page in the browser: `?lang=` (the step-up pages), else the document's
 * `lang`, else Vietnamese. `/admin/**` is outside the `[[lang]]` routes.
 */
export function browserLocale(): Locale {
	const fromQuery = new URLSearchParams(location.search).get('lang');
	if (isLocale(fromQuery)) return fromQuery;
	const fromDocument = document.documentElement.lang;
	return isLocale(fromDocument) ? fromDocument : DEFAULT_LOCALE;
}
