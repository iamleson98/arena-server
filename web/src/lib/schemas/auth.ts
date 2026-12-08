import { z } from 'zod';
import { ADULT_AGE, MIN_AGE, ageOn, nameError, normaliseName } from './profile.ts';

/**
 * Account forms. The browser checks shape and length; the server checks the same schema and
 * then the rest (common passwords, a taken name, the token), answering with field errors.
 * Tokens from email links never travel in a schema field: the page reads them from the URL
 * fragment and posts them as a separate `token` field.
 */

export const EMAIL_MAX_CHARS = 254;
export const PASSWORD_MIN_CHARS = 10;
export const PASSWORD_MAX_CHARS = 128;

export type AuthMessages = {
	email: string;
	passwordShort: string;
	passwordLong: string;
	passwordRequired: string;
	mismatch: string;
	name: string;
	birthDate: string;
	tooYoung: string;
	guardian: string;
	rules: string;
};

const email = (m: Pick<AuthMessages, 'email'>) =>
	z.string().trim().min(1, m.email).max(EMAIL_MAX_CHARS, m.email).pipe(z.email(m.email));

const chars = (value: string) => [...value.normalize('NFC')].length;

const newPassword = (m: Pick<AuthMessages, 'passwordShort' | 'passwordLong'>) =>
	z
		.string()
		.refine((value) => chars(value) >= PASSWORD_MIN_CHARS, { error: m.passwordShort })
		.refine((value) => chars(value) <= PASSWORD_MAX_CHARS, { error: m.passwordLong });

const anyPassword = (m: Pick<AuthMessages, 'passwordRequired'>) =>
	z.string().min(1, m.passwordRequired).max(1024, m.passwordRequired);

export const signInSchema = (m: AuthMessages) =>
	z.object({ email: email(m), password: anyPassword(m) });

export const emailOnlySchema = (m: AuthMessages) => z.object({ email: email(m) });

const profileFields = (m: AuthMessages) => ({
	displayName: z
		.string()
		.transform(normaliseName)
		.refine((name) => nameError(name) === null, { error: m.name }),
	birthDate: z.string().refine((value) => ageOn(value, Date.now()) !== null, {
		error: m.birthDate
	}),
	guardianConsent: z.boolean(),
	acceptRules: z.boolean().refine((accepted) => accepted, { error: m.rules })
});

type ProfileShape = { birthDate: string; guardianConsent: boolean };

/** Age rules as field errors: 16+, and under 18 the guardian box ticked. */
const checkAge =
	(m: AuthMessages) =>
	(value: ProfileShape, ctx: z.RefinementCtx): void => {
		const age = ageOn(value.birthDate, Date.now());
		if (age === null) return;
		if (age < MIN_AGE)
			ctx.addIssue({ code: 'custom', path: ['birthDate'], message: m.tooYoung });
		else if (age < ADULT_AGE && !value.guardianConsent) {
			ctx.addIssue({ code: 'custom', path: ['guardianConsent'], message: m.guardian });
		}
	};

/** Step two of an email sign-up (the link's token travels separately). */
export const signupSchema = (m: AuthMessages) =>
	z
		.object({ ...profileFields(m), password: newPassword(m), confirm: z.string() })
		.superRefine(checkAge(m))
		.refine((value) => value.password === value.confirm, {
			path: ['confirm'],
			error: m.mismatch
		});

/** Finishing a Google sign-up: the profile only. */
export const googleSignupSchema = (m: AuthMessages) =>
	z.object(profileFields(m)).superRefine(checkAge(m));

export const newPasswordSchema = (m: AuthMessages) =>
	z
		.object({ password: newPassword(m), confirm: z.string() })
		.refine((value) => value.password === value.confirm, {
			path: ['confirm'],
			error: m.mismatch
		});

export const changePasswordSchema = (m: AuthMessages) =>
	z
		.object({ currentPassword: anyPassword(m), password: newPassword(m), confirm: z.string() })
		.refine((value) => value.password === value.confirm, {
			path: ['confirm'],
			error: m.mismatch
		});

export const changeEmailSchema = (m: AuthMessages) =>
	z.object({ newEmail: email(m), currentPassword: anyPassword(m) });

/** The `token` field of the link pages: the 43-character base64url token, nothing else. */
export const LINK_TOKEN = /^[A-Za-z0-9_-]{43}$/;
