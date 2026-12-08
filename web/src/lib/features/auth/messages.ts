import type { TranslationKey } from '#lib/i18n/index.js';
import type { AuthMessages } from '#lib/schemas/auth.js';

/** The account forms' validation messages in the page's language (the server uses the same). */
export const authMessages = (t: (key: TranslationKey) => string): AuthMessages => ({
	email: t('auth.v.email'),
	passwordShort: t('auth.v.passwordShort'),
	passwordLong: t('auth.v.passwordLong'),
	passwordRequired: t('auth.v.passwordRequired'),
	mismatch: t('auth.v.mismatch'),
	name: t('auth.v.name'),
	birthDate: t('auth.v.birthDate'),
	tooYoung: t('auth.v.tooYoung'),
	guardianName: t('auth.v.guardianName'),
	guardianEmail: t('auth.v.guardianEmail'),
	rules: t('auth.v.rules')
});
