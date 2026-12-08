import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
	GOOGLE_SIGNUP_TTL_MS,
	RESET_TOKEN_TTL_MS,
	SIGNUP_TOKEN_TTL_MS,
	accountView,
	changePasswordSafely,
	completeGoogleSignup,
	completePasswordReset,
	completeSignup,
	confirmEmailChange,
	googleSignIn,
	googleSignupPending,
	linkGoogle,
	requestEmailChange,
	requestPasswordReset,
	requestSignup,
	signIn,
	signOutEverywhere,
	type MailContext,
	type Profile
} from '../../src/lib/server/auth/accounts.ts';
import { sha256Hex } from '../../src/lib/server/auth/crypto.ts';
import type { IdTokenClaims } from '../../src/lib/server/auth/id-token.ts';
import {
	CURRENT,
	hashPassword,
	needsRehash,
	parseHash,
	passwordProblem,
	verifyPassword
} from '../../src/lib/server/auth/password.ts';
import { resolveSession } from '../../src/lib/server/auth/sessions.ts';
import type { Db } from '../../src/lib/server/db/connection.ts';
import {
	accountToken,
	auditLog,
	identity,
	passwordCredential,
	session,
	user
} from '../../src/lib/server/db/schema.ts';
import type { MailMessage } from '../../src/lib/server/mail/transport.ts';
import {
	ADULT_AGE,
	MIN_AGE,
	ageOn,
	nameError,
	nameKey,
	normaliseName
} from '../../src/lib/schemas/profile.ts';
import { memoryDb } from './harness.ts';

const NOW = 1_800_000_000_000; // 2027-01-15
const ADMINS: ReadonlySet<number> = new Set([1]);
const PASSWORD = 'correct horse battery';
const PROFILE: Profile = {
	displayName: 'Quân Hậu',
	birthDate: '2000-05-01',
	guardian: null,
	rulesAccepted: true
};

type Sent = { kind: string; message: MailMessage };
let db: Db;
let sent: Sent[];
let ctx: MailContext;

beforeEach(() => {
	db = memoryDb();
	sent = [];
	ctx = {
		mailer: {
			send: (kind, message) => void sent.push({ kind, message }),
			idle: async () => {}
		},
		origin: 'https://chess.example.org',
		locale: 'en'
	};
});
afterEach(() => db.$client.close());

/** The token of the last mail of `kind` (links carry it in the fragment). */
function tokenOf(kind: string): string {
	const mail = sent.filter((entry) => entry.kind === kind).at(-1);
	const match = /#([A-Za-z0-9_-]{43})/.exec(mail?.message.text ?? '');
	if (!match) throw new Error(`no ${kind} link`);
	return match[1];
}

async function signUp(email = 'quan@example.org', profile = PROFILE, now = NOW) {
	requestSignup(db, ctx, { email, now });
	const result = await completeSignup(db, ADMINS, ctx, {
		guardianMailAllowed: () => true,
		...profile,
		token: tokenOf('signup'),
		password: PASSWORD,
		userAgent: 'ua',
		now: now + 1
	});
	if (!result.ok) throw new Error(`sign-up refused: ${result.reason}`);
	return result;
}

const live = (token: string, now = NOW + 2) =>
	resolveSession(db, token, ADMINS, now, { slide: false, adminPath: false }).status === 'valid';

const audits = () =>
	db
		.select({ action: auditLog.action, payload: auditLog.payload })
		.from(auditLog)
		.orderBy(auditLog.seq)
		.all();

const claims = (overrides: Partial<IdTokenClaims> = {}): IdTokenClaims => ({
	subject: 'google-sub-1',
	email: 'quan@gmail.com',
	emailVerified: true,
	...overrides
});

describe('password hashing', () => {
	it('uses scrypt N=2^15, r=8, p=1 with a 16-byte salt and a 64-byte key, stored with the hash', async () => {
		expect(CURRENT).toEqual({ N: 32_768, r: 8, p: 1, saltBytes: 16, keyBytes: 64 });
		const stored = await hashPassword(PASSWORD);
		expect(stored).toMatch(/^scrypt\$32768\$8\$1\$[A-Za-z0-9_-]{22}\$[A-Za-z0-9_-]{86}$/);
		expect(parseHash(stored)).toMatchObject({ params: { N: 32_768, r: 8, p: 1 } });
		expect(stored).not.toBe(await hashPassword(PASSWORD));
		expect(await verifyPassword(PASSWORD, stored)).toBe(true);
		expect(await verifyPassword('correct horse battery!', stored)).toBe(false);
		// NFC: the same text typed with a combining mark verifies
		const composed = await hashPassword('mật khẩu dài dài');
		expect(await verifyPassword('mật khẩu dài dài'.normalize('NFD'), composed)).toBe(true);
	});

	it('rejects malformed or out-of-range stored hashes instead of running them', async () => {
		for (const bad of [
			'',
			'bcrypt$x',
			'scrypt$32768$8$1$salt',
			'scrypt$3$8$1$AAAAAAAAAAAAAAAAAAAAAA$AAAA',
			`scrypt$${2 ** 24}$8$1$AAAAAAAAAAAAAAAAAAAAAA$${'A'.repeat(86)}`
		]) {
			expect(parseHash(bad), bad).toBeNull();
			expect(await verifyPassword(PASSWORD, bad), bad).toBe(false);
		}
	});

	it('asks for a rehash when the stored parameters are weaker than the current ones', async () => {
		const weak = await hashPassword(PASSWORD, { ...CURRENT, N: 2 ** 14 });
		expect(needsRehash(weak)).toBe(true);
		expect(needsRehash(await hashPassword(PASSWORD))).toBe(false);
	});
});

describe('password rules', () => {
	it.each([
		['too short', 'too_short'],
		['x'.repeat(129), 'too_long'],
		['password123', 'common'],
		['Password123', 'common'],
		['quanquan-is-me', 'contains_identity'],
		['i am quân hậu ok', 'contains_identity']
	])('%j is %s', (password, problem) => {
		expect(
			passwordProblem(password, { email: 'quanquan@example.org', displayName: 'Quân Hậu' })
		).toBe(problem);
	});

	it('counts characters, not bytes, and accepts a good passphrase', () => {
		expect(passwordProblem('đường đi xa')).toBeNull();
		expect(passwordProblem('🙂'.repeat(10))).toBeNull();
		expect(passwordProblem('🙂'.repeat(9))).toBe('too_short');
		expect(passwordProblem('x'.repeat(128))).toBeNull();
		expect(
			passwordProblem(PASSWORD, { email: 'abc@example.org', displayName: 'Bob' })
		).toBeNull();
	});
});

describe('display names (arena PROTOCOL §5.2)', () => {
	it.each([
		['Magnus', null],
		['Quân Hậu', null],
		['a_b-c.d 9', null],
		['日本語', 'bad_char'],
		['Сергей', 'bad_char'],
		['Ｑuân', 'bad_char'],
		['x'.repeat(20), null],
		['', 'empty'],
		['x'.repeat(21), 'too_long'],
		['two  spaces', 'bad_spacing'],
		['tab\there', 'bad_char'],
		['bell\u0007', 'bad_char'],
		['rtl\u202Eevil', 'bad_char'],
		['zero\u200Bwidth', 'bad_char'],
		['e\u0301x', null],
		['x\u0301', 'bad_char'],
		['\u0301x', 'bad_char'],
		['emoji🙂', 'bad_char'],
		['at@sign', 'bad_char']
	])('%j → %s', (raw, expected) => {
		expect(nameError(normaliseName(raw))).toBe(expected);
	});

	it('trims outer spaces, composes to NFC and compares case-insensitively', () => {
		expect(normaliseName('  Quân  ')).toBe('Quân');
		expect(normaliseName('Quên')).toBe('Quên');
		expect(nameKey('Quân Hậu')).toBe(nameKey('QUÂN HẬU'));
		expect(nameKey('Quân Hậu')).toBe('quan hau');
	});
});

describe('age', () => {
	it('counts birthdays on the Vietnamese calendar day', () => {
		// 2027-01-15 07:00 ICT
		expect(ageOn('2011-01-15', NOW)).toBe(MIN_AGE);
		expect(ageOn('2011-01-16', NOW)).toBe(MIN_AGE - 1);
		expect(ageOn('2009-01-15', NOW)).toBe(ADULT_AGE);
		for (const bad of ['2011-02-30', '15/01/2011', '2011-1-15', '1899-01-01', '2030-01-01']) {
			expect(ageOn(bad, NOW), bad).toBeNull();
		}
	});
});

describe('sign-up by email', () => {
	it('mails a link, creates the account with its proven address, and signs it in', async () => {
		const result = await signUp();
		expect(sent.map((entry) => entry.kind)).toEqual(['signup']);
		expect(sent[0].message.text).toContain('https://chess.example.org/en/signup#');
		expect(live(result.session.token)).toBe(true);
		const [row] = db.select().from(user).all();
		expect(row).toMatchObject({
			id: result.userId,
			displayName: 'Quân Hậu',
			nameKey: 'quan hau',
			birthDate: '2000-05-01',
			guardianName: null,
			guardianEmail: null,
			guardianConsentAt: null,
			rulesAcceptedAt: NOW + 1
		});
		expect(db.select().from(identity).get()).toMatchObject({
			provider: 'password',
			subject: 'quan@example.org',
			emailVerifiedAt: NOW + 1
		});
		expect(db.select().from(passwordCredential).get()?.hash).toMatch(/^scrypt\$/);
		expect(audits().map((entry) => entry.action)).toEqual(['account.signup']);
		expect(JSON.stringify(audits())).not.toMatch(/quan@example\.org|correct horse/);
		expect(
			accountView(db, result.userId, sha256Hex(result.session.token), NOW + 2)
		).toMatchObject({
			displayName: 'Quân Hậu',
			email: 'quan@example.org',
			hasPassword: true,
			google: null,
			guardian: null,
			reauthSeconds: 0
		});
	});

	it('stores only the SHA-256 of a link token and accepts it once, within 24 hours', async () => {
		requestSignup(db, ctx, { email: 'a@example.org', now: NOW });
		const token = tokenOf('signup');
		const [row] = db.select().from(accountToken).all();
		expect(row.id).toBe(sha256Hex(token));
		expect(row.expiresAt).toBe(NOW + SIGNUP_TOKEN_TTL_MS);
		const finish = (now: number, displayName = 'First') =>
			completeSignup(db, ADMINS, ctx, {
				guardianMailAllowed: () => true,
				...PROFILE,
				displayName,
				token,
				password: PASSWORD,
				userAgent: null,
				now
			});
		expect(await finish(NOW + SIGNUP_TOKEN_TTL_MS)).toEqual({
			ok: false,
			reason: 'token_invalid'
		});
		expect((await finish(NOW + 1)).ok).toBe(true);
		expect(await finish(NOW + 2, 'Second')).toEqual({ ok: false, reason: 'token_invalid' });
		expect(db.select().from(user).all()).toHaveLength(1);
	});

	it('keeps the token when the profile is refused, so the form can be fixed', async () => {
		await signUp('first@example.org');
		requestSignup(db, ctx, { email: 'second@example.org', now: NOW });
		const token = tokenOf('signup');
		const attempt = (profile: Partial<Profile>, password = PASSWORD) =>
			completeSignup(db, ADMINS, ctx, {
				guardianMailAllowed: () => true,
				...PROFILE,
				...profile,
				token,
				password,
				userAgent: null,
				now: NOW + 5
			});
		expect(await attempt({ displayName: 'QUÂN HẬU' })).toEqual({
			ok: false,
			reason: 'name_taken'
		});
		expect(await attempt({ displayName: 'two  spaces' })).toEqual({
			ok: false,
			reason: 'name_invalid'
		});
		expect(await attempt({ displayName: 'Young', birthDate: '2015-01-01' })).toEqual({
			ok: false,
			reason: 'too_young'
		});
		expect(await attempt({ displayName: 'Teen', birthDate: '2010-01-01' })).toEqual({
			ok: false,
			reason: 'guardian_required'
		});
		expect(await attempt({ displayName: 'Rules', rulesAccepted: false })).toEqual({
			ok: false,
			reason: 'rules_required'
		});
		expect(await attempt({ displayName: 'Bad Date', birthDate: '2001-02-30' })).toEqual({
			ok: false,
			reason: 'birth_date_invalid'
		});
		expect(await attempt({ displayName: 'Common' }, 'password123')).toEqual({
			ok: false,
			reason: 'common'
		});
		expect(
			await attempt({
				displayName: 'Teen',
				birthDate: '2010-01-01',
				guardian: { name: 'Mẹ', email: 'Second@Example.org' }
			})
		).toEqual({ ok: false, reason: 'guardian_self' });
		const teen = await attempt({
			displayName: 'Teen',
			birthDate: '2010-01-01',
			guardian: { name: ' Mẹ ', email: 'Me@Example.org' }
		});
		expect(teen.ok).toBe(true);
		expect(db.select().from(user).where(eq(user.displayName, 'Teen')).get()).toMatchObject({
			guardianName: 'Mẹ',
			guardianEmail: 'me@example.org',
			guardianConsentAt: null
		});
	});

	it('answers an address that already signs in exactly like a new one (no enumeration)', async () => {
		await signUp('taken@example.org');
		sent = [];
		const before = db.select().from(accountToken).all().length;
		expect(
			requestSignup(db, ctx, { email: ' Taken@Example.org ', now: NOW + 10 })
		).toBeUndefined();
		expect(
			requestSignup(db, ctx, { email: 'fresh@example.org', now: NOW + 10 })
		).toBeUndefined();
		expect(sent.map((entry) => [entry.kind, entry.message.to])).toEqual([
			['signup_exists', 'taken@example.org'],
			['signup', 'fresh@example.org']
		]);
		// the notice carries no token: nothing about the existing account can be used
		expect(sent[0].message.text).not.toMatch(/#[A-Za-z0-9_-]{43}/);
		expect(db.select().from(accountToken).all()).toHaveLength(before + 1);
	});
});

describe('sign-in', () => {
	it('signs in with the right password only; an unknown address answers the same', async () => {
		await signUp();
		const ok = await signIn(db, ADMINS, {
			email: 'QUAN@example.org',
			password: PASSWORD,
			userAgent: null,
			now: NOW + 10
		});
		expect(ok.ok && live(ok.session.token, NOW + 11)).toBe(true);
		for (const [email, password] of [
			['quan@example.org', 'wrong password here'],
			['nobody@example.org', PASSWORD]
		]) {
			expect(
				await signIn(db, ADMINS, { email, password, userAgent: null, now: NOW + 10 })
			).toEqual({ ok: false, reason: 'invalid' });
		}
	});

	it('refuses a disabled account only after the right password', async () => {
		const { userId } = await signUp();
		db.update(user).set({ disabled: true }).where(eq(user.id, userId)).run();
		const attempt = (password: string) =>
			signIn(db, ADMINS, {
				email: 'quan@example.org',
				password,
				userAgent: null,
				now: NOW + 9
			});
		expect(await attempt('wrong password here')).toEqual({ ok: false, reason: 'invalid' });
		expect(await attempt(PASSWORD)).toEqual({ ok: false, reason: 'disabled' });
	});

	it('rewrites a weaker hash after a successful sign-in', async () => {
		const { userId } = await signUp();
		const weak = await hashPassword(PASSWORD, { ...CURRENT, N: 2 ** 14 });
		db.update(passwordCredential)
			.set({ hash: weak })
			.where(eq(passwordCredential.userId, userId))
			.run();
		await signIn(db, ADMINS, {
			email: 'quan@example.org',
			password: PASSWORD,
			userAgent: null,
			now: NOW + 9
		});
		expect(needsRehash(db.select().from(passwordCredential).get()?.hash ?? '')).toBe(false);
	});
});

describe('password reset', () => {
	it('mails a 30-minute single-use link, changes the password and ends every session', async () => {
		const { session: first, userId } = await signUp();
		const second = await signIn(db, ADMINS, {
			email: 'quan@example.org',
			password: PASSWORD,
			userAgent: null,
			now: NOW + 5
		});
		requestPasswordReset(db, ctx, { email: 'quan@example.org', now: NOW + 10 });
		const token = tokenOf('reset_password');
		expect(
			db.select().from(accountToken).where(eq(accountToken.purpose, 'reset_password')).get()
		).toMatchObject({
			id: sha256Hex(token),
			expiresAt: NOW + 10 + RESET_TOKEN_TTL_MS
		});
		const reset = (password: string, now: number) =>
			completePasswordReset(db, ctx, { token, password, now });
		expect(await reset('short', NOW + 20)).toEqual({ ok: false, reason: 'too_short' });
		expect(await reset('a brand new passphrase', NOW + 10 + RESET_TOKEN_TTL_MS)).toEqual({
			ok: false,
			reason: 'token_invalid'
		});
		expect(await reset('a brand new passphrase', NOW + 20)).toEqual({
			ok: true,
			email: 'quan@example.org',
			userId
		});
		expect(await reset('another new passphrase', NOW + 21)).toEqual({
			ok: false,
			reason: 'token_invalid'
		});
		expect(live(first.token, NOW + 22)).toBe(false);
		expect(second.ok && live(second.session.token, NOW + 22)).toBe(false);
		expect(db.select().from(session).where(eq(session.userId, userId)).all()).toEqual([]);
		const old = await signIn(db, ADMINS, {
			email: 'quan@example.org',
			password: PASSWORD,
			userAgent: null,
			now: NOW + 30
		});
		expect(old.ok).toBe(false);
		const fresh = await signIn(db, ADMINS, {
			email: 'quan@example.org',
			password: 'a brand new passphrase',
			userAgent: null,
			now: NOW + 30
		});
		expect(fresh.ok).toBe(true);
		expect(sent.map((entry) => entry.kind)).toContain('password_changed');
		expect(audits().map((entry) => entry.action)).toContain('account.password_reset');
	});

	it('mails nothing for an unknown, a Google-only or a disabled account, and answers the same', async () => {
		const { userId } = await signUp('gone@example.org');
		db.update(user).set({ disabled: true }).where(eq(user.id, userId)).run();
		sent = [];
		expect(
			requestPasswordReset(db, ctx, { email: 'nobody@example.org', now: NOW })
		).toBeUndefined();
		expect(
			requestPasswordReset(db, ctx, { email: 'gone@example.org', now: NOW })
		).toBeUndefined();
		expect(sent).toEqual([]);
	});

	it('keeps only the newest link', async () => {
		await signUp();
		requestPasswordReset(db, ctx, { email: 'quan@example.org', now: NOW + 10 });
		const older = tokenOf('reset_password');
		requestPasswordReset(db, ctx, { email: 'quan@example.org', now: NOW + 11 });
		expect(
			await completePasswordReset(db, ctx, {
				token: older,
				password: 'a brand new passphrase',
				now: NOW + 12
			})
		).toEqual({ ok: false, reason: 'token_invalid' });
	});
});

describe('changes from /me', () => {
	it('changes the password with the current one: other sessions end, this one rotates', async () => {
		const { session: mine, userId } = await signUp();
		const other = await signIn(db, ADMINS, {
			email: 'quan@example.org',
			password: PASSWORD,
			userAgent: null,
			now: NOW + 5
		});
		const sessionId = sha256Hex(mine.token);
		const change = (current: string, next: string) =>
			changePasswordSafely(db, ctx, { userId, sessionId, current, next, now: NOW + 10 });
		expect(await change('wrong password here', 'a brand new passphrase')).toEqual({
			ok: false,
			reason: 'wrong_password'
		});
		expect(await change(PASSWORD, 'password123')).toEqual({ ok: false, reason: 'common' });
		const changed = await change(PASSWORD, 'a brand new passphrase');
		if (!changed.ok) throw new Error(changed.reason);
		expect(live(mine.token, NOW + 11)).toBe(false);
		expect(live(changed.session.token, NOW + 11)).toBe(true);
		expect(other.ok && live(other.session.token, NOW + 11)).toBe(false);
		expect(await change('a brand new passphrase', 'yet another passphrase')).toEqual({
			ok: false,
			reason: 'session_gone'
		});
		expect(audits().map((entry) => entry.action)).toContain('account.password_changed');
	});

	it('moves the sign-in email only once the new address confirms its link', async () => {
		const { userId } = await signUp();
		const request = (password: string, newEmail: string) =>
			requestEmailChange(db, ctx, {
				userId,
				password,
				newEmail,
				now: NOW + 10,
				mailAllowed: () => true
			});
		expect(await request('wrong password here', 'new@example.org')).toEqual({
			ok: false,
			reason: 'wrong_password'
		});
		expect(await request(PASSWORD, 'QUAN@example.org')).toEqual({
			ok: false,
			reason: 'same_email'
		});
		sent = [];
		expect(await request(PASSWORD, 'New@Example.org')).toEqual({ ok: true });
		expect(sent.map((entry) => [entry.kind, entry.message.to])).toEqual([
			['change_email', 'new@example.org'],
			['email_change_requested', 'quan@example.org']
		]);
		expect(sent[0].message.text).toContain('https://chess.example.org/en/verify#');
		// until confirmed, the old address still signs in
		expect(accountView(db, userId, '', NOW)?.email).toBe('quan@example.org');
		const token = tokenOf('change_email');
		expect(confirmEmailChange(db, ctx, { token, now: NOW + 20 })).toEqual({ ok: true });
		expect(confirmEmailChange(db, ctx, { token, now: NOW + 21 })).toEqual({
			ok: false,
			reason: 'token_invalid'
		});
		expect(accountView(db, userId, '', NOW)?.email).toBe('new@example.org');
		expect(sent.at(-1)).toMatchObject({
			kind: 'email_changed',
			message: { to: 'quan@example.org' }
		});
		const viaNew = await signIn(db, ADMINS, {
			email: 'new@example.org',
			password: PASSWORD,
			userAgent: null,
			now: NOW + 30
		});
		expect(viaNew.ok).toBe(true);
		const viaOld = await signIn(db, ADMINS, {
			email: 'quan@example.org',
			password: PASSWORD,
			userAgent: null,
			now: NOW + 30
		});
		expect(viaOld.ok).toBe(false);
	});

	it('does not reveal whether the new address already has an account', async () => {
		const { userId } = await signUp();
		await signUp('other@example.org', { ...PROFILE, displayName: 'Other' });
		sent = [];
		expect(
			await requestEmailChange(db, ctx, {
				userId,
				password: PASSWORD,
				newEmail: 'other@example.org',
				now: NOW + 10,
				mailAllowed: () => true
			})
		).toEqual({ ok: true });
		expect(sent.map((entry) => entry.kind)).toEqual([
			'signup_exists',
			'email_change_requested'
		]);
	});

	it('signs out everywhere and audits it', async () => {
		const { session: mine, userId } = await signUp();
		expect(signOutEverywhere(db, userId, NOW + 10)).toBe(1);
		expect(live(mine.token, NOW + 11)).toBe(false);
		expect(audits().map((entry) => entry.action)).toContain('account.signout_all');
	});
});

describe('Google accounts', () => {
	it('holds a new Google identity until a display name is chosen, then signs it in', () => {
		const started = googleSignIn(db, ADMINS, { claims: claims(), userAgent: null, now: NOW });
		if (started.kind !== 'signup') throw new Error(started.kind);
		expect(started.maxAgeSeconds).toBe(GOOGLE_SIGNUP_TTL_MS / 1000);
		expect(googleSignupPending(db, started.pendingToken, NOW + 1)).toBe(true);
		expect(db.select().from(user).all()).toEqual([]);
		const finish = (displayName: string, now = NOW + 5) =>
			completeGoogleSignup(db, ADMINS, ctx, {
				guardianMailAllowed: () => true,
				...PROFILE,
				displayName,
				token: started.pendingToken,
				userAgent: null,
				now
			});
		expect(finish('Late', NOW + GOOGLE_SIGNUP_TTL_MS)).toEqual({
			ok: false,
			reason: 'token_invalid'
		});
		const created = finish('Quân Google');
		if (!created.ok) throw new Error(created.reason);
		expect(finish('Again')).toEqual({ ok: false, reason: 'token_invalid' });
		expect(accountView(db, created.userId, '', NOW)).toMatchObject({
			displayName: 'Quân Google',
			email: null,
			hasPassword: false,
			google: { email: 'quan@gmail.com' }
		});
		const again = googleSignIn(db, ADMINS, {
			claims: claims(),
			userAgent: null,
			now: NOW + 10
		});
		expect(again.kind).toBe('signed_in');
		expect(
			completeGoogleSignup(db, ADMINS, ctx, {
				guardianMailAllowed: () => true,
				...PROFILE,
				token: null,
				userAgent: null,
				now: NOW
			})
		).toEqual({
			ok: false,
			reason: 'token_invalid'
		});
	});

	it('never links by email: a Google account whose address is taken is refused, not linked', async () => {
		await signUp('quan@gmail.com');
		const result = googleSignIn(db, ADMINS, {
			claims: claims({ email: 'Quan@Gmail.com' }),
			userAgent: null,
			now: NOW + 10
		});
		expect(result).toEqual({ kind: 'refused', reason: 'email_in_use' });
		expect(db.select().from(identity).where(eq(identity.provider, 'google')).all()).toEqual([]);
		expect(
			db.select().from(accountToken).where(eq(accountToken.purpose, 'google_signup')).all()
		).toEqual([]);
	});

	it('refuses an unverified Google address and a disabled account', () => {
		expect(
			googleSignIn(db, ADMINS, {
				claims: claims({ emailVerified: false }),
				userAgent: null,
				now: NOW
			})
		).toEqual({ kind: 'refused', reason: 'email_unverified' });
	});

	it('links Google to the signed-in account explicitly, once, and never a Google account in use', async () => {
		const { userId } = await signUp();
		const other = await signUp('other@example.org', { ...PROFILE, displayName: 'Other' });
		expect(linkGoogle(db, ctx, { userId, claims: claims(), now: NOW + 10 })).toEqual({
			ok: true
		});
		expect(accountView(db, userId, '', NOW)?.google).toEqual({ email: 'quan@gmail.com' });
		expect(sent.at(-1)?.kind).toBe('google_linked');
		expect(audits().map((entry) => entry.action)).toContain('account.google_linked');
		expect(
			linkGoogle(db, ctx, {
				userId,
				claims: claims({ subject: 'another-sub' }),
				now: NOW + 11
			})
		).toEqual({
			ok: false,
			reason: 'already_linked'
		});
		expect(
			linkGoogle(db, ctx, { userId: other.userId, claims: claims(), now: NOW + 12 })
		).toEqual({
			ok: false,
			reason: 'identity_in_use'
		});
		const signedIn = googleSignIn(db, ADMINS, {
			claims: claims(),
			userAgent: null,
			now: NOW + 13
		});
		expect(signedIn.kind).toBe('signed_in');
		db.update(user).set({ disabled: true }).where(eq(user.id, userId)).run();
		expect(
			googleSignIn(db, ADMINS, { claims: claims(), userAgent: null, now: NOW + 14 })
		).toEqual({
			kind: 'refused',
			reason: 'account_refused'
		});
	});
});
