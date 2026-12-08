import { and, desc, eq, inArray, isNotNull, isNull, lte, ne, type SQL } from 'drizzle-orm';
import type { Locale } from '../../i18n/locales.ts';
import type { Db } from '../db/connection.ts';
import { userActor } from '../db/ids.ts';
import {
	accountToken,
	identity,
	passwordCredential,
	session,
	user,
	type AccountTokenPurpose
} from '../db/schema.ts';
import {
	renderMail,
	type MailInput,
	type MailKind,
	type Mailer,
	type SignInMethod
} from '../mail/index.ts';
import { getCurrentRules } from '../participation/rules.ts';
import { audit } from '../standings/audit.ts';
import type { IdTokenClaims } from './id-token.ts';
import type { DeviceAccount } from './known-device.ts';
import { randomToken, sha256Hex } from './crypto.ts';
import {
	ADULT_AGE,
	GUARDIAN_CONSENT_VERSION,
	MIN_AGE,
	ageOn,
	guardianConsentMissing,
	nameError,
	nameKey,
	normaliseName
} from './names.ts';
import {
	burnPasswordCheck,
	hashPassword,
	needsRehash,
	passwordProblem,
	verifyPassword,
	type PasswordProblem
} from './password.ts';
import {
	createSession,
	revokeAllSessions,
	revokeOtherSessions,
	rotateSession,
	type Conn,
	type RotatedSession
} from './sessions.ts';

/**
 * Accounts of our own: email + password and Google identities on an integer user id.
 *
 * - Sign-up by email is two steps: the address gets a single-use link (`signup`, 24 h); only
 *   following it lets the person choose a display name and a password, so every password
 *   account starts with a proven address, unverified accounts never hold a name, and the answer
 *   to "sign up with this address" is the same whether or not it already has an account (that
 *   owner gets a "you already have an account" mail instead).
 * - Sign-in answers one generic failure for an unknown address and a wrong password, and spends
 *   the same scrypt work on both; per-address backoff (`signinBackoff`) is applied by the route.
 * - Password reset: a single-use token (32 random bytes, only its SHA-256 stored, 30 minutes);
 *   a reset revokes every session. The request answers the same for any address.
 * - Email change: the new address must be proven (`change_email` link) before it signs in; the
 *   old one keeps working until then and is told about the request and the change.
 * - One verified address, one account (DECISIONS D-58): an address proven by any identity of an
 *   account (its sign-in email, or a verified Google address) cannot sign up again, by email or
 *   by Google, nor become another account's sign-in email. Nothing ever links by email: a
 *   Google account whose address is taken is told to sign in with the password and link Google
 *   from `/me`, which needs the password entered again within `REAUTH_WINDOW_MS`.
 * - A player under 18 names a parent or guardian, who confirms consent from their own emailed
 *   link (`guardian_consent`, 72 hours, resendable from `/me`); `guardianConsentMissing` is what
 *   later gates (season join, payout) ask.
 *
 * Security events go to the hash-chained audit log in the transaction of the change; payloads
 * never carry a password, token, code, email address or IP.
 */

export const SIGNUP_TOKEN_TTL_MS = 24 * 3_600_000;
export const CHANGE_EMAIL_TTL_MS = 24 * 3_600_000;
export const RESET_TOKEN_TTL_MS = 30 * 60_000;
export const GOOGLE_SIGNUP_TTL_MS = 30 * 60_000;
export const GUARDIAN_TOKEN_TTL_MS = 72 * 3_600_000;
/** How long after the password was entered again on `/me` a Google link may start. */
export const REAUTH_WINDOW_MS = 5 * 60_000;
/** Expired or used tokens removed per write: bounded work, never a table scan. */
const PURGE_BATCH = 200;

type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];

/** Where account mail goes: the site origin and the language of the page that asked. */
export type MailContext = { mailer: Mailer; origin: string; locale: Locale };

export type OpenedSession = { token: string; maxAgeSeconds: number };

/** The canonical form of an email address: trimmed, NFC, lower case. */
export const normaliseEmail = (raw: string): string => raw.trim().normalize('NFC').toLowerCase();

const GMAIL_DOMAINS = new Set(['gmail.com', 'googlemail.com']);

/**
 * The mailbox an address delivers to, for telling a player's own address from their guardian's
 * (D-59): lower case, without a `+tag`, and for Gmail without dots and under one domain. Only
 * compared, never stored or used to send.
 */
export function canonicalMailbox(raw: string): string {
	const email = normaliseEmail(raw);
	const at = email.lastIndexOf('@');
	if (at < 0) return email;
	let local = email.slice(0, at);
	let domain = email.slice(at + 1);
	const plus = local.indexOf('+');
	if (plus >= 0) local = local.slice(0, plus);
	if (GMAIL_DOMAINS.has(domain)) {
		local = local.replaceAll('.', '');
		domain = 'gmail.com';
	}
	return `${local}@${domain}`;
}

export type ProfileProblem =
	| 'name_invalid'
	| 'name_taken'
	| 'birth_date_invalid'
	| 'too_young'
	| 'guardian_required'
	| 'guardian_self'
	| 'rules_required';

/** The parent or guardian a player under 18 names at sign-up. */
export type Guardian = { name: string; email: string };

export type Profile = {
	displayName: string;
	birthDate: string;
	/** Required under 18, ignored from 18 on. */
	guardian: Guardian | null;
	rulesAccepted: boolean;
};

/** The guardian recorded for a profile: only under 18, with a normalised address. */
function guardianOf(profile: Profile, now: number): Guardian | null {
	const age = ageOn(profile.birthDate, now);
	if (age === null || age >= ADULT_AGE || profile.guardian === null) return null;
	return { name: profile.guardian.name.trim(), email: normaliseEmail(profile.guardian.email) };
}

/**
 * Checks what sign-up captures (name rules, 16+, a guardian under 18 whose address is not the
 * player's own, the rules). `ownEmail` is the address the account signs up with.
 */
function profileProblem(
	conn: Conn,
	profile: Profile,
	ownEmail: string,
	now: number
): ProfileProblem | null {
	const name = normaliseName(profile.displayName);
	if (nameError(name) !== null) return 'name_invalid';
	const age = ageOn(profile.birthDate, now);
	if (age === null) return 'birth_date_invalid';
	if (age < MIN_AGE) return 'too_young';
	if (age < ADULT_AGE) {
		const guardian = guardianOf(profile, now);
		if (guardian === null || guardian.name === '' || guardian.email === '')
			return 'guardian_required';
		if (canonicalMailbox(guardian.email) === canonicalMailbox(ownEmail)) return 'guardian_self';
	}
	if (!profile.rulesAccepted) return 'rules_required';
	const taken = conn
		.select({ id: user.id })
		.from(user)
		.where(eq(user.nameKey, nameKey(name)))
		.get();
	return taken ? 'name_taken' : null;
}

/** A new account; under 18 it also gets its guardian's consent link (returned, to be mailed). */
function insertUser(
	tx: Tx,
	profile: Profile,
	now: number
): { userId: number; guardianMail: GuardianMail | null } {
	const name = normaliseName(profile.displayName);
	const guardian = guardianOf(profile, now);
	const rules = getCurrentRules(tx, now);
	const userId = tx
		.insert(user)
		.values({
			displayName: name,
			nameKey: nameKey(name),
			birthDate: profile.birthDate,
			guardianName: guardian?.name ?? null,
			guardianEmail: guardian?.email ?? null,
			rulesVersion: rules?.version ?? null,
			rulesAcceptedAt: now,
			createdAt: now
		})
		.returning({ id: user.id })
		.get().id;
	if (guardian === null) return { userId, guardianMail: null };
	const token = issueToken(tx, {
		purpose: 'guardian_consent',
		userId,
		email: guardian.email,
		ttlMs: GUARDIAN_TOKEN_TTL_MS,
		now
	});
	return { userId, guardianMail: { to: guardian.email, token, player: name } };
}

/** A guardian's consent link to mail once the transaction that made it has committed. */
type GuardianMail = { to: string; token: string; player: string };

/**
 * True when a verified address belongs to an identity of an account (any account but
 * `exceptUserId`): such an address is taken, for sign-up as for an email change.
 */
function emailTaken(conn: Conn, email: string, exceptUserId: number | null = null): boolean {
	const conditions: SQL[] = [eq(identity.email, email), isNotNull(identity.emailVerifiedAt)];
	if (exceptUserId !== null) conditions.push(ne(identity.userId, exceptUserId));
	return (
		conn
			.select({ userId: identity.userId })
			.from(identity)
			.where(and(...conditions))
			.limit(1)
			.get() !== undefined
	);
}

/** Removes a batch of expired tokens (used ones expire too) through the `expires_at` index. */
function purgeTokens(conn: Conn, now: number): void {
	conn.delete(accountToken)
		.where(
			inArray(
				accountToken.id,
				conn
					.select({ id: accountToken.id })
					.from(accountToken)
					.where(lte(accountToken.expiresAt, now))
					.limit(PURGE_BATCH)
			)
		)
		.run();
}

/** Stores a new single-use token and returns it (only its hash is kept). */
function issueToken(
	conn: Conn,
	input: {
		purpose: AccountTokenPurpose;
		userId: number | null;
		email: string;
		subject?: string;
		ttlMs: number;
		now: number;
	}
): string {
	const token = randomToken(32);
	conn.insert(accountToken)
		.values({
			id: sha256Hex(token),
			purpose: input.purpose,
			userId: input.userId,
			email: input.email,
			subject: input.subject ?? null,
			createdAt: input.now,
			expiresAt: input.now + input.ttlMs
		})
		.run();
	return token;
}

const TOKEN_SHAPE = /^[A-Za-z0-9_-]{43}$/;

type TokenRow = typeof accountToken.$inferSelect;

/** A live (unused, unexpired) token of `purpose`, or `null`. Reads only. */
function liveToken(
	conn: Conn,
	token: string,
	purpose: AccountTokenPurpose,
	now: number
): TokenRow | null {
	if (!TOKEN_SHAPE.test(token)) return null;
	const row = conn
		.select()
		.from(accountToken)
		.where(eq(accountToken.id, sha256Hex(token)))
		.get();
	if (!row || row.purpose !== purpose || row.usedAt !== null || row.expiresAt <= now) return null;
	return row;
}

/** Compare-and-set: marks a token used; `false` when it was already used (a replay or a race). */
const burnToken = (conn: Conn, id: string, now: number): boolean =>
	conn
		.update(accountToken)
		.set({ usedAt: now })
		.where(and(eq(accountToken.id, id), isNull(accountToken.usedAt)))
		.run().changes === 1;

/** Burns every other live token of a user and purpose (a new link replaces the old ones). */
const burnOthers = (conn: Conn, userId: number, purpose: AccountTokenPurpose, now: number) =>
	conn
		.update(accountToken)
		.set({ usedAt: now })
		.where(
			and(
				eq(accountToken.userId, userId),
				eq(accountToken.purpose, purpose),
				isNull(accountToken.usedAt)
			)
		)
		.run();

function send(
	ctx: MailContext,
	kind: MailKind,
	to: string,
	extra: Omit<MailInput, 'to' | 'locale' | 'origin'> = {}
) {
	ctx.mailer.send(
		kind,
		renderMail(kind, { to, locale: ctx.locale, origin: ctx.origin, ...extra })
	);
}

const passwordIdentityByEmail = (conn: Conn, email: string) =>
	conn
		.select()
		.from(identity)
		.where(and(eq(identity.provider, 'password'), eq(identity.subject, email)))
		.get();

const passwordIdentityOf = (conn: Conn, userId: number) =>
	conn
		.select()
		.from(identity)
		.where(and(eq(identity.userId, userId), eq(identity.provider, 'password')))
		.get();

const sendGuardianMail = (ctx: MailContext, mail: GuardianMail | null) => {
	if (mail) send(ctx, 'guardian_consent', mail.to, { token: mail.token, name: mail.player });
};

/**
 * What a sign-up adds to its profile: whether the guardian's address may get a mail now. Over
 * its limit the consent link is not sent and nothing is said; `/me` can send it again later.
 */
type GuardianMailLimit = { guardianMailAllowed: (email: string) => boolean };

/** The guardian mail of a new account, if the guardian's address is within its mail limit. */
const withinLimit = (mail: GuardianMail | null, limit: GuardianMailLimit): GuardianMail | null =>
	mail && limit.guardianMailAllowed(mail.to) ? mail : null;

/** How the account signs in, for the notices that list it (never a hash or a subject). */
function signInMethods(conn: Conn, userId: number): SignInMethod[] {
	return conn
		.select({ provider: identity.provider, email: identity.email })
		.from(identity)
		.where(eq(identity.userId, userId))
		.orderBy(desc(identity.provider))
		.all();
}

/** The address account notices go to: the sign-in email, else a verified Google address. */
function contactEmail(conn: Conn, userId: number): string | null {
	const rows = conn.select().from(identity).where(eq(identity.userId, userId)).all();
	const password = rows.find((row) => row.provider === 'password');
	if (password?.email) return password.email;
	const google = rows.find((row) => row.provider === 'google' && row.emailVerifiedAt !== null);
	return google?.email ?? null;
}

function openSession(
	tx: Tx,
	userId: number,
	admins: ReadonlySet<number>,
	userAgent: string | null,
	now: number
): OpenedSession {
	const opened = createSession(tx, { userId, admin: admins.has(userId), userAgent, now });
	return { token: opened.token, maxAgeSeconds: opened.maxAgeSeconds };
}

// ---- sign-up by email ---------------------------------------------------------------------

/**
 * Step one of an email sign-up. Always "sent" for the caller: a new address gets the sign-up
 * link, an address that already signs in gets a notice instead. Nothing else differs.
 */
export function requestSignup(
	db: Db,
	ctx: MailContext,
	input: { email: string; now: number }
): void {
	const email = normaliseEmail(input.email);
	const result = db.transaction((tx) => {
		purgeTokens(tx, input.now);
		if (emailTaken(tx, email)) return { kind: 'exists' as const };
		const token = issueToken(tx, {
			purpose: 'signup',
			userId: null,
			email,
			ttlMs: SIGNUP_TOKEN_TTL_MS,
			now: input.now
		});
		return { kind: 'new' as const, token };
	});
	if (result.kind === 'exists') send(ctx, 'signup_exists', email);
	else send(ctx, 'signup', email, { token: result.token });
}

export type CompleteSignupResult =
	| { ok: true; session: OpenedSession; userId: number }
	| {
			ok: false;
			reason: 'token_invalid' | 'email_taken' | ProfileProblem | PasswordProblem;
	  };

/**
 * Step two: the link's token, a password and the profile. The token is burned only when the
 * account is created (a taken name can be fixed and the form sent again), and the account, its
 * proven address, its password, the audit row and the first session are one transaction; a
 * guardian's consent link goes out after it, within the guardian address's mail limit.
 */
export async function completeSignup(
	db: Db,
	admins: ReadonlySet<number>,
	ctx: MailContext,
	input: Profile &
		GuardianMailLimit & {
			token: string;
			password: string;
			userAgent: string | null;
			now: number;
		}
): Promise<CompleteSignupResult> {
	const { now } = input;
	const row = liveToken(db, input.token, 'signup', now);
	if (!row) return { ok: false, reason: 'token_invalid' };
	const weak = passwordProblem(input.password, {
		email: row.email,
		displayName: normaliseName(input.displayName)
	});
	if (weak) return { ok: false, reason: weak };
	const early = profileProblem(db, input, row.email, now);
	if (early) return { ok: false, reason: early };
	const hash = await hashPassword(input.password);

	let guardianMail: GuardianMail | null = null;
	const result = db.transaction((tx): CompleteSignupResult => {
		const live = liveToken(tx, input.token, 'signup', now);
		if (!live) return { ok: false, reason: 'token_invalid' };
		const problem = profileProblem(tx, input, live.email, now);
		if (problem) return { ok: false, reason: problem };
		if (!burnToken(tx, live.id, now)) return { ok: false, reason: 'token_invalid' };
		// two links for one address, or a Google account that took the address meanwhile: the
		// first account wins, this link is spent for nothing
		if (emailTaken(tx, live.email)) return { ok: false, reason: 'email_taken' };
		const created = insertUser(tx, input, now);
		const { userId } = created;
		guardianMail = created.guardianMail;
		tx.insert(identity)
			.values({
				provider: 'password',
				subject: live.email,
				userId,
				email: live.email,
				emailVerifiedAt: now,
				createdAt: now
			})
			.run();
		tx.insert(passwordCredential).values({ userId, hash, updatedAt: now }).run();
		audit(tx, {
			at: now,
			actor: userActor(userId),
			action: 'account.signup',
			target: userActor(userId),
			payload: { provider: 'password' }
		});
		return { ok: true, userId, session: openSession(tx, userId, admins, input.userAgent, now) };
	});
	if (result.ok) sendGuardianMail(ctx, withinLimit(guardianMail, input));
	return result;
}

// ---- Google ---------------------------------------------------------------------------------

export type GoogleSignInResult =
	| { kind: 'signed_in'; session: OpenedSession; userId: number }
	| { kind: 'signup'; pendingToken: string; maxAgeSeconds: number }
	| { kind: 'refused'; reason: 'email_unverified' | 'account_refused' | 'email_in_use' };

/**
 * A verified Google identity: signs its account in, or, for a subject we do not know, holds it
 * in a `google_signup` token (its own cookie, 30 minutes) until the person chooses a display
 * name. A new Google identity whose address an account already holds is refused
 * (`email_in_use`): never linked automatically, never a second account. A known identity's
 * address is refreshed unless another account holds it. Google accounts must have a verified
 * address.
 */
export function googleSignIn(
	db: Db,
	admins: ReadonlySet<number>,
	input: { claims: IdTokenClaims; userAgent: string | null; now: number }
): GoogleSignInResult {
	const { claims, now } = input;
	return db.transaction((tx): GoogleSignInResult => {
		const known = tx
			.select({ userId: identity.userId, disabled: user.disabled })
			.from(identity)
			.innerJoin(user, eq(user.id, identity.userId))
			.where(and(eq(identity.provider, 'google'), eq(identity.subject, claims.subject)))
			.get();
		if (known) {
			if (known.disabled) return { kind: 'refused', reason: 'account_refused' };
			const email = claims.email === null ? null : normaliseEmail(claims.email);
			if (email !== null && claims.emailVerified && !emailTaken(tx, email, known.userId)) {
				tx.update(identity)
					.set({ email, emailVerifiedAt: now })
					.where(
						and(eq(identity.provider, 'google'), eq(identity.subject, claims.subject))
					)
					.run();
			}
			return {
				kind: 'signed_in',
				userId: known.userId,
				session: openSession(tx, known.userId, admins, input.userAgent, now)
			};
		}
		if (claims.email === null || !claims.emailVerified) {
			return { kind: 'refused', reason: 'email_unverified' };
		}
		const email = normaliseEmail(claims.email);
		if (emailTaken(tx, email)) return { kind: 'refused', reason: 'email_in_use' };
		purgeTokens(tx, now);
		const pendingToken = issueToken(tx, {
			purpose: 'google_signup',
			userId: null,
			email,
			subject: claims.subject,
			ttlMs: GOOGLE_SIGNUP_TTL_MS,
			now
		});
		return { kind: 'signup', pendingToken, maxAgeSeconds: GOOGLE_SIGNUP_TTL_MS / 1000 };
	});
}

/** True while a pending Google sign-up token is live (the completion page shows its form). */
export const googleSignupPending = (conn: Conn, token: string | null, now: number): boolean =>
	token !== null && liveToken(conn, token, 'google_signup', now) !== null;

export type CompleteGoogleSignupResult =
	| { ok: true; session: OpenedSession; userId: number }
	| { ok: false; reason: 'token_invalid' | 'email_taken' | ProfileProblem };

/**
 * Creates the account of a pending Google sign-up: profile, identity, audit and session at once;
 * a guardian's consent link goes out after it, within the guardian address's mail limit.
 */
export function completeGoogleSignup(
	db: Db,
	admins: ReadonlySet<number>,
	ctx: MailContext,
	input: Profile &
		GuardianMailLimit & { token: string | null; userAgent: string | null; now: number }
): CompleteGoogleSignupResult {
	const { now } = input;
	let guardianMail: GuardianMail | null = null;
	const result = db.transaction((tx): CompleteGoogleSignupResult => {
		const live = input.token === null ? null : liveToken(tx, input.token, 'google_signup', now);
		if (!live || live.subject === null) return { ok: false, reason: 'token_invalid' };
		const problem = profileProblem(tx, input, live.email, now);
		if (problem) return { ok: false, reason: problem };
		if (!burnToken(tx, live.id, now)) return { ok: false, reason: 'token_invalid' };
		const taken = tx
			.select({ userId: identity.userId })
			.from(identity)
			.where(and(eq(identity.provider, 'google'), eq(identity.subject, live.subject)))
			.get();
		if (taken) return { ok: false, reason: 'token_invalid' };
		// the address was taken while the person chose a name
		if (emailTaken(tx, live.email)) return { ok: false, reason: 'email_taken' };
		const created = insertUser(tx, input, now);
		const { userId } = created;
		guardianMail = created.guardianMail;
		tx.insert(identity)
			.values({
				provider: 'google',
				subject: live.subject,
				userId,
				email: live.email,
				emailVerifiedAt: now,
				createdAt: now
			})
			.run();
		audit(tx, {
			at: now,
			actor: userActor(userId),
			action: 'account.signup',
			target: userActor(userId),
			payload: { provider: 'google' }
		});
		return { ok: true, userId, session: openSession(tx, userId, admins, input.userAgent, now) };
	});
	if (result.ok) sendGuardianMail(ctx, withinLimit(guardianMail, input));
	return result;
}

export type LinkGoogleResult =
	{ ok: true } | { ok: false; reason: 'identity_in_use' | 'already_linked' | 'account_refused' };

/**
 * Links a verified Google identity to the signed-in account that started the link (the state
 * row remembers who; the start needed a recent re-entry of the password). Refused when that
 * Google account already signs in somewhere, or when the account already has a Google identity.
 * A Google address another account holds is kept unverified on this one.
 */
export function linkGoogle(
	db: Db,
	ctx: MailContext,
	input: { userId: number; claims: IdTokenClaims; now: number }
): LinkGoogleResult {
	const { userId, claims, now } = input;
	const result = db.transaction((tx): LinkGoogleResult => {
		const account = tx
			.select({ disabled: user.disabled })
			.from(user)
			.where(eq(user.id, userId))
			.get();
		if (!account || account.disabled) return { ok: false, reason: 'account_refused' };
		const owner = tx
			.select({ userId: identity.userId })
			.from(identity)
			.where(and(eq(identity.provider, 'google'), eq(identity.subject, claims.subject)))
			.get();
		if (owner) {
			return {
				ok: false,
				reason: owner.userId === userId ? 'already_linked' : 'identity_in_use'
			};
		}
		const existing = tx
			.select({ subject: identity.subject })
			.from(identity)
			.where(and(eq(identity.userId, userId), eq(identity.provider, 'google')))
			.get();
		if (existing) return { ok: false, reason: 'already_linked' };
		const email = claims.email === null ? null : normaliseEmail(claims.email);
		const verified = email !== null && claims.emailVerified && !emailTaken(tx, email, userId);
		tx.insert(identity)
			.values({
				provider: 'google',
				subject: claims.subject,
				userId,
				email,
				emailVerifiedAt: verified ? now : null,
				createdAt: now
			})
			.run();
		audit(tx, {
			at: now,
			actor: userActor(userId),
			action: 'account.google_linked',
			target: userActor(userId),
			payload: {}
		});
		return { ok: true };
	});
	if (result.ok) {
		const to = contactEmail(db, userId);
		if (to) send(ctx, 'google_linked', to);
	}
	return result;
}

// ---- sign-in --------------------------------------------------------------------------------

/**
 * The account an address signs in to with a password and its password's epoch, or `null`. Only
 * for checking a browser's known-device cookie against it: the answer never reaches the caller.
 */
export function passwordAccountOf(conn: Conn, email: string): DeviceAccount | null {
	const userId = passwordIdentityByEmail(conn, normaliseEmail(email))?.userId;
	return userId === undefined ? null : deviceAccountOf(conn, userId);
}

/**
 * The known-device identity of an account that has a password, or `null` (Google only): the
 * cookie is issued under it and stops matching once the password is reset or changed.
 */
export function deviceAccountOf(conn: Conn, userId: number): DeviceAccount | null {
	const row = conn
		.select({ updatedAt: passwordCredential.updatedAt })
		.from(passwordCredential)
		.where(eq(passwordCredential.userId, userId))
		.get();
	return row ? { userId, passwordUpdatedAt: row.updatedAt } : null;
}

export type SignInResult =
	| { ok: true; session: OpenedSession; userId: number }
	| { ok: false; reason: 'invalid' | 'disabled' };

/**
 * Email + password. An unknown address and a wrong password give the same `invalid` after the
 * same scrypt work. A hash weaker than the current parameters is rewritten on success.
 */
export async function signIn(
	db: Db,
	admins: ReadonlySet<number>,
	input: { email: string; password: string; userAgent: string | null; now: number }
): Promise<SignInResult> {
	const email = normaliseEmail(input.email);
	const row = db
		.select({ userId: identity.userId, hash: passwordCredential.hash, disabled: user.disabled })
		.from(identity)
		.innerJoin(passwordCredential, eq(passwordCredential.userId, identity.userId))
		.innerJoin(user, eq(user.id, identity.userId))
		.where(and(eq(identity.provider, 'password'), eq(identity.subject, email)))
		.get();
	if (!row) {
		await burnPasswordCheck(input.password);
		return { ok: false, reason: 'invalid' };
	}
	if (!(await verifyPassword(input.password, row.hash))) return { ok: false, reason: 'invalid' };
	if (row.disabled) return { ok: false, reason: 'disabled' };
	const rehash = needsRehash(row.hash) ? await hashPassword(input.password) : null;
	const { now } = input;
	return db.transaction((tx): SignInResult => {
		if (rehash !== null) {
			tx.update(passwordCredential)
				.set({ hash: rehash })
				.where(
					and(
						eq(passwordCredential.userId, row.userId),
						eq(passwordCredential.hash, row.hash)
					)
				)
				.run();
		}
		return {
			ok: true,
			userId: row.userId,
			session: openSession(tx, row.userId, admins, input.userAgent, now)
		};
	});
}

// ---- password reset -------------------------------------------------------------------------

/**
 * Asks for a reset link. Only an address that signs in with a password (on an account that is
 * not disabled) gets one; every caller sees the same answer. A new link replaces older ones.
 */
export function requestPasswordReset(
	db: Db,
	ctx: MailContext,
	input: { email: string; now: number }
): void {
	const email = normaliseEmail(input.email);
	const token = db.transaction((tx) => {
		purgeTokens(tx, input.now);
		const found = tx
			.select({ userId: identity.userId, disabled: user.disabled })
			.from(identity)
			.innerJoin(user, eq(user.id, identity.userId))
			.where(and(eq(identity.provider, 'password'), eq(identity.subject, email)))
			.get();
		if (!found || found.disabled) return null;
		burnOthers(tx, found.userId, 'reset_password', input.now);
		return issueToken(tx, {
			purpose: 'reset_password',
			userId: found.userId,
			email,
			ttlMs: RESET_TOKEN_TTL_MS,
			now: input.now
		});
	});
	if (token !== null) send(ctx, 'reset_password', email, { token });
}

export type ResetResult =
	| { ok: true; email: string; userId: number }
	| { ok: false; reason: 'token_invalid' | PasswordProblem };

/**
 * Sets a new password from a reset link: the token is burned, the password replaced and every
 * session of the account revoked in one transaction; a disabled account is refused. The
 * account's address is told, with every way the account signs in (a Google account linked by
 * someone else shows up there). `email` is the sign-in address, for the caller to clear its
 * sign-in lockouts.
 */
export async function completePasswordReset(
	db: Db,
	ctx: MailContext,
	input: { token: string; password: string; now: number }
): Promise<ResetResult> {
	const { now } = input;
	const row = liveToken(db, input.token, 'reset_password', now);
	if (!row || row.userId === null) return { ok: false, reason: 'token_invalid' };
	const userId = row.userId;
	const account = db
		.select({ displayName: user.displayName })
		.from(user)
		.where(eq(user.id, userId))
		.get();
	const weak = passwordProblem(input.password, {
		email: row.email,
		displayName: account?.displayName
	});
	if (weak) return { ok: false, reason: weak };
	const hash = await hashPassword(input.password);
	let methods: SignInMethod[] = [];
	const result = db.transaction((tx): ResetResult => {
		const live = liveToken(tx, input.token, 'reset_password', now);
		if (!live || !burnToken(tx, live.id, now)) return { ok: false, reason: 'token_invalid' };
		// the address the link went to must still be the account's sign-in email
		const current = passwordIdentityOf(tx, userId);
		if (!current || current.subject !== live.email)
			return { ok: false, reason: 'token_invalid' };
		const account = tx
			.select({ disabled: user.disabled })
			.from(user)
			.where(eq(user.id, userId))
			.get();
		if (!account || account.disabled) return { ok: false, reason: 'token_invalid' };
		burnOthers(tx, userId, 'reset_password', now);
		tx.update(passwordCredential)
			.set({ hash, updatedAt: now })
			.where(eq(passwordCredential.userId, userId))
			.run();
		const sessionsRevoked = revokeAllSessions(tx, userId);
		audit(tx, {
			at: now,
			actor: userActor(userId),
			action: 'account.password_reset',
			target: userActor(userId),
			payload: { sessionsRevoked }
		});
		methods = signInMethods(tx, userId);
		return { ok: true, email: live.email, userId };
	});
	if (result.ok) send(ctx, 'password_changed', row.email, { methods });
	return result;
}

// ---- signed-in changes ----------------------------------------------------------------------

export type ChangePasswordResult =
	| { ok: true; session: RotatedSession }
	| { ok: false; reason: 'wrong_password' | 'no_password' | 'session_gone' | PasswordProblem };

/**
 * Changes the password of the signed-in account after checking the current one. Every other
 * session is revoked and this one is rotated (a new cookie token, same absolute limit).
 */
export async function changePassword(
	db: Db,
	ctx: MailContext,
	input: { userId: number; sessionId: string; current: string; next: string; now: number }
): Promise<ChangePasswordResult> {
	const { userId, now } = input;
	const row = db
		.select({
			hash: passwordCredential.hash,
			email: identity.email,
			displayName: user.displayName
		})
		.from(passwordCredential)
		.innerJoin(
			identity,
			and(eq(identity.userId, passwordCredential.userId), eq(identity.provider, 'password'))
		)
		.innerJoin(user, eq(user.id, passwordCredential.userId))
		.where(eq(passwordCredential.userId, userId))
		.get();
	if (!row) return { ok: false, reason: 'no_password' };
	if (!(await verifyPassword(input.current, row.hash)))
		return { ok: false, reason: 'wrong_password' };
	const weak = passwordProblem(input.next, { email: row.email, displayName: row.displayName });
	if (weak) return { ok: false, reason: weak };
	const hash = await hashPassword(input.next);
	const result = db.transaction((tx): ChangePasswordResult => {
		const updated = tx
			.update(passwordCredential)
			.set({ hash, updatedAt: now })
			.where(
				and(eq(passwordCredential.userId, userId), eq(passwordCredential.hash, row.hash))
			)
			.run();
		// a concurrent change won: this one was checked against a password that is gone
		if (updated.changes !== 1) return { ok: false, reason: 'wrong_password' };
		const revoked = revokeOtherSessions(tx, userId, input.sessionId);
		const rotated = rotateSession(tx, input.sessionId, now);
		if (!rotated) throw new SessionGone();
		burnOthers(tx, userId, 'reset_password', now);
		audit(tx, {
			at: now,
			actor: userActor(userId),
			action: 'account.password_changed',
			target: userActor(userId),
			payload: { sessionsRevoked: revoked }
		});
		return { ok: true, session: rotated };
	});
	if (result.ok && row.email) {
		send(ctx, 'password_changed', row.email, { methods: signInMethods(db, userId) });
	}
	return result;
}

/** Thrown inside a transaction to roll it back when the caller's session disappeared. */
class SessionGone extends Error {
	override readonly name = 'SessionGone';
}

/** Runs `changePassword`, turning a vanished session into a refusal instead of an exception. */
export async function changePasswordSafely(
	db: Db,
	ctx: MailContext,
	input: Parameters<typeof changePassword>[2]
): Promise<ChangePasswordResult> {
	try {
		return await changePassword(db, ctx, input);
	} catch (error) {
		if (error instanceof SessionGone) return { ok: false, reason: 'session_gone' };
		throw error;
	}
}

export type EmailChangeResult =
	{ ok: true } | { ok: false; reason: 'wrong_password' | 'no_password' | 'same_email' };

/**
 * Asks to change the sign-in email: the current password is checked, the new address gets a
 * `change_email` link (or, if another account holds it verified, the "already has an account"
 * notice: the answer is the same), and the current address is told about the request.
 */
export async function requestEmailChange(
	db: Db,
	ctx: MailContext,
	input: {
		userId: number;
		password: string;
		newEmail: string;
		now: number;
		/**
		 * Asked once the password is right: `false` (the new address had its share of mail) ends
		 * the request there, with the same answer and nothing sent.
		 */
		mailAllowed: () => boolean;
	}
): Promise<EmailChangeResult> {
	const { userId, now } = input;
	const email = normaliseEmail(input.newEmail);
	const row = db
		.select({ hash: passwordCredential.hash, email: identity.email })
		.from(passwordCredential)
		.innerJoin(
			identity,
			and(eq(identity.userId, passwordCredential.userId), eq(identity.provider, 'password'))
		)
		.where(eq(passwordCredential.userId, userId))
		.get();
	if (!row || row.email === null) return { ok: false, reason: 'no_password' };
	if (!(await verifyPassword(input.password, row.hash)))
		return { ok: false, reason: 'wrong_password' };
	if (email === row.email) return { ok: false, reason: 'same_email' };
	if (!input.mailAllowed()) return { ok: true };
	const token = db.transaction((tx) => {
		purgeTokens(tx, now);
		burnOthers(tx, userId, 'change_email', now);
		audit(tx, {
			at: now,
			actor: userActor(userId),
			action: 'account.email_change_requested',
			target: userActor(userId),
			payload: {}
		});
		if (emailTaken(tx, email, userId)) return null;
		return issueToken(tx, {
			purpose: 'change_email',
			userId,
			email,
			ttlMs: CHANGE_EMAIL_TTL_MS,
			now
		});
	});
	if (token === null) send(ctx, 'signup_exists', email);
	else send(ctx, 'change_email', email, { token });
	send(ctx, 'email_change_requested', row.email, { email });
	return { ok: true };
}

export type ConfirmEmailResult =
	{ ok: true } | { ok: false; reason: 'token_invalid' | 'email_taken' };

/**
 * Confirms a new sign-in email from its link: the password identity moves to the new address
 * (proven now), pending reset links for the old address die, and the old address is told.
 */
export function confirmEmailChange(
	db: Db,
	ctx: MailContext,
	input: { token: string; now: number }
): ConfirmEmailResult {
	const { now } = input;
	let previous: string | null = null;
	let next = '';
	const result = db.transaction((tx): ConfirmEmailResult => {
		const live = liveToken(tx, input.token, 'change_email', now);
		if (!live || live.userId === null) return { ok: false, reason: 'token_invalid' };
		const current = passwordIdentityOf(tx, live.userId);
		if (!current) return { ok: false, reason: 'token_invalid' };
		if (emailTaken(tx, live.email, live.userId)) return { ok: false, reason: 'email_taken' };
		if (!burnToken(tx, live.id, now)) return { ok: false, reason: 'token_invalid' };
		tx.update(identity)
			.set({ subject: live.email, email: live.email, emailVerifiedAt: now })
			.where(and(eq(identity.userId, live.userId), eq(identity.provider, 'password')))
			.run();
		burnOthers(tx, live.userId, 'reset_password', now);
		burnOthers(tx, live.userId, 'change_email', now);
		audit(tx, {
			at: now,
			actor: userActor(live.userId),
			action: 'account.email_changed',
			target: userActor(live.userId),
			payload: {}
		});
		previous = current.email;
		next = live.email;
		return { ok: true };
	});
	if (result.ok && previous !== null && previous !== next) {
		send(ctx, 'email_changed', previous, { email: next });
	}
	return result;
}

/** "Sign out everywhere", audited. */
export function signOutEverywhere(db: Db, userId: number, now: number): number {
	return db.transaction((tx) => {
		const sessionsRevoked = revokeAllSessions(tx, userId);
		audit(tx, {
			at: now,
			actor: userActor(userId),
			action: 'account.signout_all',
			target: userActor(userId),
			payload: { sessionsRevoked }
		});
		return sessionsRevoked;
	});
}

// ---- re-entering the password, unlinking Google ---------------------------------------------

export type ReauthResult =
	{ ok: true } | { ok: false; reason: 'wrong_password' | 'no_password' | 'session_gone' };

/**
 * The signed-in person enters the password again (`/me`): this session remembers when
 * (`reauth_at`), and for `REAUTH_WINDOW_MS` it may start a Google link. A rotated session starts
 * without it.
 */
export async function reauthenticate(
	db: Db,
	input: { userId: number; sessionId: string; password: string; now: number }
): Promise<ReauthResult> {
	const credential = db
		.select({ hash: passwordCredential.hash })
		.from(passwordCredential)
		.where(eq(passwordCredential.userId, input.userId))
		.get();
	if (!credential) return { ok: false, reason: 'no_password' };
	if (!(await verifyPassword(input.password, credential.hash)))
		return { ok: false, reason: 'wrong_password' };
	const updated = db
		.update(session)
		.set({ reauthAt: input.now })
		.where(and(eq(session.id, input.sessionId), eq(session.userId, input.userId)))
		.run();
	return updated.changes === 1 ? { ok: true } : { ok: false, reason: 'session_gone' };
}

/** Until when a re-entry of the password at `reauthAt` counts, or `null` once it is over. */
const reauthUntil = (reauthAt: number | null | undefined, now: number): number | null =>
	reauthAt !== null &&
	reauthAt !== undefined &&
	reauthAt <= now &&
	now - reauthAt <= REAUTH_WINDOW_MS
		? reauthAt + REAUTH_WINDOW_MS
		: null;

/** When the password was last entered again on `sessionId`, if it is a session of `userId`. */
const sessionReauthAt = (conn: Conn, sessionId: string, userId: number) =>
	conn
		.select({ at: session.reauthAt })
		.from(session)
		.where(and(eq(session.id, sessionId), eq(session.userId, userId)))
		.get()?.at;

/** True while the session's last password re-entry is within `REAUTH_WINDOW_MS`. */
export const recentlyReauthenticated = (
	conn: Conn,
	input: { sessionId: string; userId: number; now: number }
): boolean => reauthUntil(sessionReauthAt(conn, input.sessionId, input.userId), input.now) !== null;

export type UnlinkGoogleResult =
	{ ok: true } | { ok: false; reason: 'wrong_password' | 'last_method' | 'not_linked' };

/**
 * Removes the Google identity of the signed-in account, after the password is entered again.
 * Refused when the account has no password (Google is its only way in). The other sessions end
 * (a session opened through that Google account must not outlive it), the change is audited in
 * the same transaction, and the account's address is told.
 */
export async function unlinkGoogle(
	db: Db,
	ctx: MailContext,
	input: { userId: number; sessionId: string; password: string; now: number }
): Promise<UnlinkGoogleResult> {
	const { userId, now } = input;
	const credential = db
		.select({ hash: passwordCredential.hash })
		.from(passwordCredential)
		.where(eq(passwordCredential.userId, userId))
		.get();
	if (!credential) return { ok: false, reason: 'last_method' };
	if (!(await verifyPassword(input.password, credential.hash)))
		return { ok: false, reason: 'wrong_password' };
	const result = db.transaction((tx): UnlinkGoogleResult => {
		// checked again inside: the last way in is never removed, whatever ran in between
		if (!passwordIdentityOf(tx, userId)) return { ok: false, reason: 'last_method' };
		const removed = tx
			.delete(identity)
			.where(and(eq(identity.userId, userId), eq(identity.provider, 'google')))
			.run().changes;
		if (removed !== 1) return { ok: false, reason: 'not_linked' };
		const sessionsRevoked = revokeOtherSessions(tx, userId, input.sessionId);
		audit(tx, {
			at: now,
			actor: userActor(userId),
			action: 'account.google_unlinked',
			target: userActor(userId),
			payload: { sessionsRevoked }
		});
		return { ok: true };
	});
	if (result.ok) {
		const to = contactEmail(db, userId);
		if (to) send(ctx, 'google_unlinked', to);
	}
	return result;
}

// ---- a guardian's consent ---------------------------------------------------------------------

export type GuardianResendResult = { ok: true } | { ok: false; reason: 'not_needed' };

/**
 * Mails the guardian a new consent link (older ones die), while the player is under 18 and the
 * consent is still missing.
 */
export function resendGuardianConsent(
	db: Db,
	ctx: MailContext,
	input: { userId: number; now: number }
): GuardianResendResult {
	const { userId, now } = input;
	const mail = db.transaction((tx): GuardianMail | null => {
		const row = tx.select().from(user).where(eq(user.id, userId)).get();
		if (!row || row.disabled || row.guardianEmail === null) return null;
		if (!guardianConsentMissing(row, now)) return null;
		purgeTokens(tx, now);
		burnOthers(tx, userId, 'guardian_consent', now);
		const token = issueToken(tx, {
			purpose: 'guardian_consent',
			userId,
			email: row.guardianEmail,
			ttlMs: GUARDIAN_TOKEN_TTL_MS,
			now
		});
		return { to: row.guardianEmail, token, player: row.displayName };
	});
	if (mail === null) return { ok: false, reason: 'not_needed' };
	sendGuardianMail(ctx, mail);
	return { ok: true };
}

/** The guardian a resend would mail, so the caller can rate limit that address. */
export const guardianEmailOf = (conn: Conn, userId: number): string | null =>
	conn.select({ email: user.guardianEmail }).from(user).where(eq(user.id, userId)).get()?.email ??
	null;

export type GuardianConsentResult =
	{ ok: true } | { ok: false; reason: 'token_invalid' | 'guardian_own_address' };

/**
 * The guardian confirms from their link: the token is burned and the consent (time and text
 * version) recorded, by compare-and-set on the guardian it was sent to, with its audit row, in
 * one transaction.
 */
export function confirmGuardianConsent(
	db: Db,
	input: { token: string; now: number }
): GuardianConsentResult {
	const { now } = input;
	return db.transaction((tx): GuardianConsentResult => {
		const live = liveToken(tx, input.token, 'guardian_consent', now);
		if (!live || live.userId === null) return { ok: false, reason: 'token_invalid' };
		if (!burnToken(tx, live.id, now)) return { ok: false, reason: 'token_invalid' };
		// the player's own mailbox, under any sign-in of the account, cannot consent for them
		const own = tx
			.select({ email: identity.email })
			.from(identity)
			.where(and(eq(identity.userId, live.userId), isNotNull(identity.email)))
			.all();
		const mailbox = canonicalMailbox(live.email);
		if (own.some((row) => row.email !== null && canonicalMailbox(row.email) === mailbox)) {
			return { ok: false, reason: 'guardian_own_address' };
		}
		const recorded = tx
			.update(user)
			.set({ guardianConsentAt: now, guardianConsentVersion: GUARDIAN_CONSENT_VERSION })
			.where(
				and(
					eq(user.id, live.userId),
					eq(user.guardianEmail, live.email),
					isNull(user.guardianConsentAt),
					eq(user.disabled, false)
				)
			)
			.run().changes;
		if (recorded !== 1) return { ok: false, reason: 'token_invalid' };
		audit(tx, {
			at: now,
			actor: userActor(live.userId),
			action: 'account.guardian_consent',
			target: userActor(live.userId),
			payload: { version: GUARDIAN_CONSENT_VERSION }
		});
		return { ok: true };
	});
}

// ---- reads for /me --------------------------------------------------------------------------

export type AccountView = {
	displayName: string;
	/** The sign-in email of a password account. */
	email: string | null;
	hasPassword: boolean;
	/** The linked Google account's address, `null` when none is linked. */
	google: { email: string | null } | null;
	/** The guardian named at sign-up (under 18), and whether their consent is still missing. */
	guardian: { name: string; email: string; pending: boolean } | null;
	/** How long this session may still start a Google link, in seconds (0: enter the password). */
	reauthSeconds: number;
	createdAt: number;
};

/** What `/me` shows about the signed-in account; never a hash or a token. */
export function accountView(
	conn: Conn,
	userId: number,
	sessionId: string,
	now: number
): AccountView | null {
	const account = conn.select().from(user).where(eq(user.id, userId)).get();
	if (!account) return null;

	const identities = conn.select().from(identity).where(eq(identity.userId, userId)).all();
	const password = identities.find((row) => row.provider === 'password');
	const google = identities.find((row) => row.provider === 'google');
	const credential = conn
		.select({ userId: passwordCredential.userId })
		.from(passwordCredential)
		.where(eq(passwordCredential.userId, userId))
		.get();
	return {
		displayName: account.displayName,
		email: password?.email ?? null,
		hasPassword: credential !== undefined,
		google: google ? { email: google.email } : null,
		guardian:
			account.guardianName !== null && account.guardianEmail !== null
				? {
						name: account.guardianName,
						email: account.guardianEmail,
						pending: guardianConsentMissing(account, now)
					}
				: null,
		reauthSeconds: Math.floor(
			Math.max(0, (reauthUntil(sessionReauthAt(conn, sessionId, userId), now) ?? now) - now) /
				1000
		),
		createdAt: account.createdAt
	};
}
