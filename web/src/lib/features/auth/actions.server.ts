import { fail, redirect, type ActionFailure, type RequestEvent } from '@sveltejs/kit';
import { translate, type TranslationKey } from '#lib/i18n/index.js';
import { DEFAULT_LOCALE, isLocale, localePath, type Locale } from '#lib/i18n/locales.js';
import {
	LINK_TOKEN,
	changeEmailSchema,
	changePasswordSchema,
	emailOnlySchema,
	googleSignupSchema,
	newPasswordSchema,
	signInSchema,
	signupSchema
} from '#lib/schemas/auth.js';
import {
	GLOBAL,
	addressKey,
	adminIds,
	authLimits,
	changePasswordSafely,
	clientKey,
	completeGoogleSignup,
	completePasswordReset,
	completeSignup,
	confirmEmailChange,
	cookieOptions,
	deployment,
	normaliseEmail,
	requestEmailChange,
	requestPasswordReset,
	requestSignup,
	revokeSession,
	safeReturnTo,
	signIn,
	signinBackoff,
	takeAll,
	truncateUserAgent,
	type Deployment,
	type MailContext
} from '#lib/server/auth/index.js';
import type { RateLimiter } from '#lib/server/auth/rate-limit.js';
import { logConfigFailure } from '#lib/server/auth/route.js';
import { db } from '#lib/server/db/index.js';
import { mailer } from '#lib/server/mail/index.js';
import { suiParseFormData } from '#lib/sui/form/kit.js';
import { authMessages } from './messages.js';
import type { AuthErrorCode, AuthFailureData } from './types.js';

// The account forms: sign-in, sign-up, the emailed links and the changes on `/me`. The hooks
// already refused a foreign Origin (CSRF) and attached the session. Every action is rate
// limited, uses the server clock and answers a refused attempt with one translated message.
// Passwords and link tokens are read from the form, handed to the service and dropped: never
// logged, echoed back or put in a URL. Requests that send mail answer the same whether or not
// the address has an account.

type Event = Pick<RequestEvent, 'locals' | 'request' | 'params' | 'cookies' | 'getClientAddress'>;

type Failure = ActionFailure<AuthFailureData>;

type Setup = {
	config: Deployment;
	admins: ReadonlySet<number>;
	mail: MailContext;
	locale: Locale;
	now: number;
	/** The caller's rate-limit key (an HMAC of its address, never the address). */
	client: string;
};

const localeOf = (event: Pick<Event, 'params'>): Locale =>
	isLocale(event.params.lang) ? event.params.lang : DEFAULT_LOCALE;

/** Where each refusal is shown and what it says. `''` is the form-level message. */
const REFUSALS: Record<AuthErrorCode, { field: string; key: TranslationKey; status: number }> = {
	invalid_input: { field: '', key: 'auth.form.problem', status: 400 },
	invalid_credentials: { field: '', key: 'auth.err.invalid_credentials', status: 400 },
	locked: { field: '', key: 'auth.err.locked', status: 429 },
	disabled: { field: '', key: 'auth.err.disabled', status: 403 },
	rate_limited: { field: '', key: 'auth.err.rate_limited', status: 429 },
	unavailable: { field: '', key: 'auth.err.unavailable', status: 503 },
	token_invalid: { field: '', key: 'auth.err.token_invalid', status: 400 },
	name_invalid: { field: 'displayName', key: 'auth.v.name', status: 400 },
	name_taken: { field: 'displayName', key: 'auth.err.name_taken', status: 409 },
	birth_date_invalid: { field: 'birthDate', key: 'auth.v.birthDate', status: 400 },
	too_young: { field: 'birthDate', key: 'auth.v.tooYoung', status: 400 },
	guardian_required: { field: 'guardianConsent', key: 'auth.v.guardian', status: 400 },
	rules_required: { field: 'acceptRules', key: 'auth.v.rules', status: 400 },
	too_short: { field: 'password', key: 'auth.v.passwordShort', status: 400 },
	too_long: { field: 'password', key: 'auth.v.passwordLong', status: 400 },
	common: { field: 'password', key: 'auth.err.common', status: 400 },
	contains_identity: { field: 'password', key: 'auth.err.contains_identity', status: 400 },
	wrong_password: { field: 'currentPassword', key: 'auth.err.wrong_password', status: 400 },
	no_password: { field: '', key: 'auth.err.no_password', status: 409 },
	same_email: { field: 'newEmail', key: 'auth.err.same_email', status: 400 },
	email_taken: { field: '', key: 'auth.err.email_taken', status: 409 },
	session_gone: { field: '', key: 'auth.err.session_gone', status: 401 }
};

function refuse(
	locale: Locale,
	code: AuthErrorCode,
	extra: { retryAfterSeconds?: number; key?: TranslationKey } = {}
): Failure {
	const refusal = REFUSALS[code];
	const params =
		extra.retryAfterSeconds === undefined ? undefined : { seconds: extra.retryAfterSeconds };
	return fail(refusal.status, {
		code,
		errors: { [refusal.field]: [translate(locale, extra.key ?? refusal.key, params)] },
		...(extra.retryAfterSeconds === undefined
			? {}
			: { retryAfterSeconds: extra.retryAfterSeconds })
	});
}

const invalid = (errors: Record<string, string[]>): Failure =>
	fail(400, { code: 'invalid_input', errors });

const messages = (locale: Locale) => authMessages((key) => translate(locale, key));

/** Configuration, clock and caller of one action; a broken configuration is a 503. */
function setup(event: Event): Setup | Failure {
	const locale = localeOf(event);
	let config: Deployment;
	let admins: ReadonlySet<number>;
	let mail: MailContext;
	try {
		config = deployment();
		admins = adminIds();
		mail = { mailer: mailer(), origin: config.origin, locale };
	} catch (cause) {
		logConfigFailure(event.locals.requestId, cause);
		return refuse(locale, 'unavailable');
	}
	const client = clientKey(event, config.secureCookies);
	if (client === null) return refuse(locale, 'unavailable');
	return { config, admins, mail, locale, now: Date.now(), client };
}

const isFailure = (value: Setup | Failure): value is Failure => !('config' in value);

/** Takes from every limiter; a refusal is the generic "too fast" with its wait. */
function limit(setup: Setup, entries: readonly (readonly [RateLimiter, string])[]): Failure | null {
	const decision = takeAll(entries, setup.now);
	return decision.ok
		? null
		: refuse(setup.locale, 'rate_limited', { retryAfterSeconds: decision.retryAfterSeconds });
}

/** The link's token, posted as its own field (read from the fragment by the page). */
function takeToken(form: FormData): string | null {
	const raw = form.get('token');
	form.delete('token');
	return typeof raw === 'string' && LINK_TOKEN.test(raw) ? raw : null;
}

const PASSWORDS = { passwordFields: ['password', 'confirm', 'currentPassword'] };

/** Opens the new session in this browser: the session it had (if any) is revoked first. */
function startSession(
	event: Event,
	setup: Setup,
	session: { token: string; maxAgeSeconds: number }
): void {
	if (event.locals.session) revokeSession(db(), event.locals.session.id);
	event.cookies.set(
		setup.config.cookieNames.session,
		session.token,
		cookieOptions(setup.config, session.maxAgeSeconds)
	);
}

const userAgent = (event: Event): string | null =>
	truncateUserAgent(event.request.headers.get('user-agent'));

// ---- sign-in ----------------------------------------------------------------------------------

/**
 * Email + password. A wrong password and an unknown address are the same answer; every
 * address, known or not, counts failures towards the same lockout backoff.
 */
export async function signin(event: Event) {
	const s = setup(event);
	if (isFailure(s)) return s;
	const form = await event.request.formData();
	const returnTo = form.get('returnTo');
	const parsed = suiParseFormData(signInSchema(messages(s.locale)), form, PASSWORDS);
	if (!parsed.ok) return invalid(parsed.errors);
	const email = normaliseEmail(parsed.data.email);
	const address = addressKey(email);
	const limited = limit(s, [
		[authLimits.signinIp, s.client],
		[authLimits.signinAddress, address],
		[authLimits.signinGlobal, GLOBAL]
	]);
	if (limited) return limited;
	const locked = signinBackoff.check(address, s.now);
	if (!locked.ok) {
		return refuse(s.locale, 'locked', { retryAfterSeconds: locked.retryAfterSeconds });
	}
	const result = await signIn(db(), s.admins, {
		email,
		password: parsed.data.password,
		userAgent: userAgent(event),
		now: s.now
	});
	if (!result.ok) {
		if (result.reason === 'invalid') {
			signinBackoff.fail(address, s.now);
			return refuse(s.locale, 'invalid_credentials');
		}
		return refuse(s.locale, 'disabled');
	}
	signinBackoff.succeed(address);
	startSession(event, s, result.session);
	redirect(303, safeReturnTo(returnTo));
}

// ---- links by email (sign-up, password reset) -----------------------------------------------

/**
 * The mail limits of a request that sends a link. Over the per-address limit nothing is sent,
 * but the answer is the same "sent" (`false` here), so the limit says nothing about an account.
 */
function mailAllowed(s: Setup, email: string): Failure | boolean {
	const limited = limit(s, [
		[authLimits.mailIp, s.client],
		[authLimits.mailGlobal, GLOBAL]
	]);
	if (limited) return limited;
	return authLimits.mailAddress.take(addressKey(email), s.now).ok;
}

/** Step one of a sign-up: the email; the link (or an "already signed up" notice) is mailed. */
export async function requestSignupLink(event: Event) {
	const s = setup(event);
	if (isFailure(s)) return s;
	const parsed = suiParseFormData(
		emailOnlySchema(messages(s.locale)),
		await event.request.formData()
	);
	if (!parsed.ok) return invalid(parsed.errors);
	const email = normaliseEmail(parsed.data.email);
	const allowed = mailAllowed(s, email);
	if (typeof allowed !== 'boolean') return allowed;
	if (allowed) requestSignup(db(), s.mail, { email, now: s.now });
	return { sent: true as const };
}

/** Step two: the link's token, the profile and a password; the new account is signed in. */
export async function finishSignup(event: Event) {
	const s = setup(event);
	if (isFailure(s)) return s;
	const form = await event.request.formData();
	const token = takeToken(form);
	const parsed = suiParseFormData(signupSchema(messages(s.locale)), form, PASSWORDS);
	if (!parsed.ok) return invalid(parsed.errors);
	const limited = limit(s, [[authLimits.tokenIp, s.client]]);
	if (limited) return limited;
	if (token === null) return refuse(s.locale, 'token_invalid');
	const result = await completeSignup(db(), s.admins, {
		token,
		password: parsed.data.password,
		displayName: parsed.data.displayName,
		birthDate: parsed.data.birthDate,
		guardianConsent: parsed.data.guardianConsent,
		rulesAccepted: parsed.data.acceptRules,
		userAgent: userAgent(event),
		now: s.now
	});
	if (!result.ok) return refuse(s.locale, result.reason);
	startSession(event, s, result.session);
	redirect(303, localePath('/me', s.locale));
}

/** A new Google account chooses its display name; the pending sign-up lives in a cookie. */
export async function finishGoogleSignup(event: Event) {
	const s = setup(event);
	if (isFailure(s)) return s;
	const parsed = suiParseFormData(
		googleSignupSchema(messages(s.locale)),
		await event.request.formData()
	);
	if (!parsed.ok) return invalid(parsed.errors);
	const limited = limit(s, [[authLimits.tokenIp, s.client]]);
	if (limited) return limited;
	const cookie = s.config.cookieNames.signup;
	const result = completeGoogleSignup(db(), s.admins, {
		token: event.cookies.get(cookie) ?? null,
		displayName: parsed.data.displayName,
		birthDate: parsed.data.birthDate,
		guardianConsent: parsed.data.guardianConsent,
		rulesAccepted: parsed.data.acceptRules,
		userAgent: userAgent(event),
		now: s.now
	});
	if (!result.ok) {
		if (result.reason !== 'token_invalid') return refuse(s.locale, result.reason);
		event.cookies.delete(cookie, cookieOptions(s.config));
		return refuse(s.locale, 'token_invalid', { key: 'auth.signup.googleExpired' });
	}
	event.cookies.delete(cookie, cookieOptions(s.config));
	startSession(event, s, result.session);
	redirect(303, localePath('/me', s.locale));
}

/** Asks for a password reset link; the answer never says whether the address has an account. */
export async function requestResetLink(event: Event) {
	const s = setup(event);
	if (isFailure(s)) return s;
	const parsed = suiParseFormData(
		emailOnlySchema(messages(s.locale)),
		await event.request.formData()
	);
	if (!parsed.ok) return invalid(parsed.errors);
	const email = normaliseEmail(parsed.data.email);
	const allowed = mailAllowed(s, email);
	if (typeof allowed !== 'boolean') return allowed;
	if (allowed) requestPasswordReset(db(), s.mail, { email, now: s.now });
	return { sent: true as const };
}

/** A new password from the reset link; every session of the account ends, this browser's too. */
export async function finishReset(event: Event) {
	const s = setup(event);
	if (isFailure(s)) return s;
	const form = await event.request.formData();
	const token = takeToken(form);
	const parsed = suiParseFormData(newPasswordSchema(messages(s.locale)), form, PASSWORDS);
	if (!parsed.ok) return invalid(parsed.errors);
	const limited = limit(s, [[authLimits.tokenIp, s.client]]);
	if (limited) return limited;
	if (token === null) return refuse(s.locale, 'token_invalid');
	const result = await completePasswordReset(db(), s.mail, {
		token,
		password: parsed.data.password,
		now: s.now
	});
	if (!result.ok) return refuse(s.locale, result.reason);
	event.cookies.delete(s.config.cookieNames.session, cookieOptions(s.config));
	return { reset: true as const };
}

/** Confirms a new sign-in email from the link mailed to it. */
export async function confirmEmail(event: Event) {
	const s = setup(event);
	if (isFailure(s)) return s;
	const token = takeToken(await event.request.formData());
	const limited = limit(s, [[authLimits.tokenIp, s.client]]);
	if (limited) return limited;
	if (token === null) return refuse(s.locale, 'token_invalid');
	const result = confirmEmailChange(db(), s.mail, { token, now: s.now });
	if (!result.ok) return refuse(s.locale, result.reason);
	return { confirmed: true as const };
}

// ---- changes on /me ---------------------------------------------------------------------------

/** The signed-in account, rate limited per user; a missing session is "signed out". */
function signedIn(event: Event, s: Setup): { userId: number; sessionId: string } | Failure {
	const { user, session } = event.locals;
	if (!user || !session) return refuse(s.locale, 'session_gone');
	const limited = limit(s, [[authLimits.accountUser, String(user.id)]]);
	return limited ?? { userId: user.id, sessionId: session.id };
}

/** Changes the password; the other sessions end and this one gets a new cookie. */
export async function changePassword(event: Event) {
	const s = setup(event);
	if (isFailure(s)) return s;
	const parsed = suiParseFormData(
		changePasswordSchema(messages(s.locale)),
		await event.request.formData(),
		PASSWORDS
	);
	if (!parsed.ok) return invalid(parsed.errors);
	const account = signedIn(event, s);
	if ('status' in account) return account;
	const result = await changePasswordSafely(db(), s.mail, {
		userId: account.userId,
		sessionId: account.sessionId,
		current: parsed.data.currentPassword,
		next: parsed.data.password,
		now: s.now
	});
	if (!result.ok) return refuse(s.locale, result.reason);
	event.cookies.set(
		s.config.cookieNames.session,
		result.session.token,
		cookieOptions(s.config, result.session.maxAgeSeconds)
	);
	return { passwordChanged: true as const };
}

/** Asks to move the sign-in email; the new address must confirm it from its link. */
export async function changeEmail(event: Event) {
	const s = setup(event);
	if (isFailure(s)) return s;
	const parsed = suiParseFormData(
		changeEmailSchema(messages(s.locale)),
		await event.request.formData(),
		PASSWORDS
	);
	if (!parsed.ok) return invalid(parsed.errors);
	const account = signedIn(event, s);
	if ('status' in account) return account;
	const email = normaliseEmail(parsed.data.newEmail);
	const limited = limit(s, [
		[authLimits.mailAddress, addressKey(email)],
		[authLimits.mailGlobal, GLOBAL]
	]);
	if (limited) return limited;
	const result = await requestEmailChange(db(), s.mail, {
		userId: account.userId,
		password: parsed.data.currentPassword,
		newEmail: email,
		now: s.now
	});
	if (!result.ok) return refuse(s.locale, result.reason);
	return { emailSent: true as const };
}
