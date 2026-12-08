import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
	GUARDIAN_TOKEN_TTL_MS,
	REAUTH_WINDOW_MS,
	accountView,
	canonicalMailbox,
	completeGoogleSignup,
	completePasswordReset,
	completeSignup,
	confirmEmailChange,
	confirmGuardianConsent,
	googleSignIn,
	linkGoogle,
	reauthenticate,
	recentlyReauthenticated,
	requestEmailChange,
	requestPasswordReset,
	requestSignup,
	resendGuardianConsent,
	unlinkGoogle,
	type MailContext,
	type Profile
} from '../../src/lib/server/auth/accounts.ts';
import { sha256Hex } from '../../src/lib/server/auth/crypto.ts';
import type { IdTokenClaims } from '../../src/lib/server/auth/id-token.ts';
import type { Db } from '../../src/lib/server/db/connection.ts';
import { accountToken, auditLog, identity, session, user } from '../../src/lib/server/db/schema.ts';
import type { MailMessage } from '../../src/lib/server/mail/transport.ts';
import {
	GUARDIAN_CONSENT_VERSION,
	guardianConsentMissing,
	nameError,
	nameKey,
	normaliseName
} from '../../src/lib/schemas/profile.ts';
import { memoryDb } from './harness.ts';

// The fixes of the accounts security review: look-alike names, one verified address per
// account, re-entering the password before a Google link, unlinking Google, the guardian's
// consent by email, and a reset that lists the sign-in methods and refuses a disabled account.

const NOW = 1_800_000_000_000; // 2027-01-15
const ADMINS: ReadonlySet<number> = new Set();
const PASSWORD = 'correct horse battery';
const ADULT: Profile = {
	displayName: 'Quân Hậu',
	birthDate: '2000-05-01',
	guardian: null,
	rulesAccepted: true
};
const MINOR: Profile = {
	displayName: 'Teen',
	birthDate: '2010-01-01',
	guardian: { name: 'Mẹ', email: 'me@example.org' },
	rulesAccepted: true
};

let db: Db;
let sent: { kind: string; message: MailMessage }[];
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

function tokenOf(kind: string): string {
	const match = /#([A-Za-z0-9_-]{43})/.exec(
		sent.filter((entry) => entry.kind === kind).at(-1)?.message.text ?? ''
	);
	if (!match) throw new Error(`no ${kind} link`);
	return match[1];
}

async function signUp(email: string, profile: Profile = ADULT, now = NOW) {
	requestSignup(db, ctx, { email, now });
	const result = await completeSignup(db, ADMINS, ctx, {
		guardianMailAllowed: () => true,
		...profile,
		token: tokenOf('signup'),
		password: PASSWORD,
		userAgent: null,
		now: now + 1
	});
	if (!result.ok) throw new Error(`sign-up refused: ${result.reason}`);
	return { ...result, sessionId: sha256Hex(result.session.token) };
}

const claims = (overrides: Partial<IdTokenClaims> = {}): IdTokenClaims => ({
	subject: 'google-sub-1',
	email: 'quan@gmail.com',
	emailVerified: true,
	...overrides
});

function googleAccount(displayName = 'Google One', overrides: Partial<IdTokenClaims> = {}) {
	const started = googleSignIn(db, ADMINS, {
		claims: claims(overrides),
		userAgent: null,
		now: NOW
	});
	if (started.kind !== 'signup') throw new Error(started.kind);
	const created = completeGoogleSignup(db, ADMINS, ctx, {
		guardianMailAllowed: () => true,
		...ADULT,
		displayName,
		token: started.pendingToken,
		userAgent: null,
		now: NOW + 1
	});
	if (!created.ok) throw new Error(created.reason);
	return { ...created, sessionId: sha256Hex(created.session.token) };
}

const actions = () =>
	db
		.select({ action: auditLog.action })
		.from(auditLog)
		.all()
		.map((row) => row.action);

describe('look-alike display names', () => {
	it('allows Latin script only, Vietnamese included, and refuses other scripts', () => {
		for (const name of [
			'Lê Văn Đức',
			'Nguyễn Thị Ánh',
			'Ơn Ưu',
			'Zoë_O.Brien-2',
			'Straße Æsir'
		]) {
			expect(nameError(normaliseName(name)), name).toBeNull();
		}
		for (const name of ['Сергей', 'Tоm', 'Ελένη', 'Ｑuân', 'ǀan', 'x²', 'ﬁne']) {
			expect(nameError(normaliseName(name)), name).toBe('bad_char');
		}
		// Latin letters with no skeleton of plain a-z, such as the iota and the barred l
		for (const name of ['Ɩvan', 'ɩvan', 'Ƚena', 'ƚena', 'Ʃam']) {
			expect(nameError(normaliseName(name)), name).toBe('bad_char');
		}
	});

	it('keys a name by its Latin skeleton, so look-alikes collide', () => {
		expect(nameKey('Lê')).toBe(nameKey('Le'));
		expect(nameKey('Đức')).toBe(nameKey('duc'));
		expect(nameKey('Arnold')).toBe(nameKey('Amold'));
		expect(nameKey('B0b')).toBe(nameKey('Bob'));
		expect(nameKey('Ivan')).toBe(nameKey('lvan'));
		expect(nameKey('vvin')).toBe(nameKey('Win'));
		expect(nameKey('S5')).toBe(nameKey('ss'));
		expect(nameKey('ĸim')).toBe(nameKey('Kim'));
		expect(nameKey('Straße')).toBe(nameKey('Strasse'));
		expect(nameKey('Æsir')).toBe(nameKey('aesir'));
		expect(nameKey('Minh')).not.toBe(nameKey('Linh'));
	});

	it('refuses a sign-up whose name looks like a taken one', async () => {
		await signUp('first@example.org', { ...ADULT, displayName: 'Lê Arnold' });
		requestSignup(db, ctx, { email: 'second@example.org', now: NOW });
		const attempt = await completeSignup(db, ADMINS, ctx, {
			guardianMailAllowed: () => true,
			...ADULT,
			displayName: 'Le Amold',
			token: tokenOf('signup'),
			password: PASSWORD,
			userAgent: null,
			now: NOW + 1
		});
		expect(attempt).toEqual({ ok: false, reason: 'name_taken' });
	});
});

describe('one verified address, one account', () => {
	it('answers an email sign-up for an address a Google account holds with the existing-account notice', () => {
		googleAccount();
		sent = [];
		requestSignup(db, ctx, { email: 'Quan@Gmail.com', now: NOW + 10 });
		expect(sent.map((entry) => [entry.kind, entry.message.to])).toEqual([
			['signup_exists', 'quan@gmail.com']
		]);
	});

	it('spends a sign-up link whose address a Google account took meanwhile', async () => {
		requestSignup(db, ctx, { email: 'quan@gmail.com', now: NOW });
		const token = tokenOf('signup');
		googleAccount();
		const late = await completeSignup(db, ADMINS, ctx, {
			guardianMailAllowed: () => true,
			...ADULT,
			displayName: 'Late',
			token,
			password: PASSWORD,
			userAgent: null,
			now: NOW + 5
		});
		expect(late).toEqual({ ok: false, reason: 'email_taken' });
		expect(db.select().from(user).all()).toHaveLength(1);
	});

	it('refuses a pending Google sign-up when an email account takes its address first', async () => {
		const started = googleSignIn(db, ADMINS, { claims: claims(), userAgent: null, now: NOW });
		if (started.kind !== 'signup') throw new Error(started.kind);
		await signUp('quan@gmail.com');
		expect(
			completeGoogleSignup(db, ADMINS, ctx, {
				guardianMailAllowed: () => true,
				...ADULT,
				displayName: 'Second',
				token: started.pendingToken,
				userAgent: null,
				now: NOW + 5
			})
		).toEqual({ ok: false, reason: 'email_taken' });
	});

	it('never moves a sign-in email onto an address another account holds', async () => {
		googleAccount();
		const { userId } = await signUp('quan@example.org');
		sent = [];
		expect(
			await requestEmailChange(db, ctx, {
				userId,
				password: PASSWORD,
				newEmail: 'quan@gmail.com',
				now: NOW + 10,
				mailAllowed: () => true
			})
		).toEqual({ ok: true });
		expect(sent.map((entry) => entry.kind)).toEqual([
			'signup_exists',
			'email_change_requested'
		]);

		// a link sent before the address was taken is refused when it is used
		const other = await signUp('other@example.org', { ...ADULT, displayName: 'Other' });
		await requestEmailChange(db, ctx, {
			userId: other.userId,
			password: PASSWORD,
			newEmail: 'later@gmail.com',
			now: NOW + 20,
			mailAllowed: () => true
		});
		const token = tokenOf('change_email');
		googleAccount('Google Two', { subject: 'google-sub-2', email: 'later@gmail.com' });
		expect(confirmEmailChange(db, ctx, { token, now: NOW + 30 })).toEqual({
			ok: false,
			reason: 'email_taken'
		});
	});

	it('lets an account move its sign-in email onto its own Google address', async () => {
		const { userId } = await signUp('quan@example.org');
		linkGoogle(db, ctx, { userId, claims: claims(), now: NOW + 5 });
		await requestEmailChange(db, ctx, {
			userId,
			password: PASSWORD,
			newEmail: 'quan@gmail.com',
			now: NOW + 10,
			mailAllowed: () => true
		});
		expect(
			confirmEmailChange(db, ctx, { token: tokenOf('change_email'), now: NOW + 20 })
		).toEqual({ ok: true });
	});

	it('sends nothing when the new address had its share of mail, with the same answer', async () => {
		const { userId } = await signUp('quan@example.org');
		sent = [];
		const answer = await requestEmailChange(db, ctx, {
			userId,
			password: PASSWORD,
			newEmail: 'new@example.org',
			now: NOW + 10,
			mailAllowed: () => false
		});
		expect(answer).toEqual({ ok: true });
		expect(sent).toEqual([]);
		expect(
			db.select().from(accountToken).where(eq(accountToken.purpose, 'change_email')).all()
		).toEqual([]);
	});

	it('keeps a linked Google address unverified when another account holds it', async () => {
		await signUp('quan@gmail.com');
		const { userId } = await signUp('other@example.org', { ...ADULT, displayName: 'Other' });
		expect(linkGoogle(db, ctx, { userId, claims: claims(), now: NOW + 5 })).toEqual({
			ok: true
		});
		expect(
			db.select().from(identity).where(eq(identity.provider, 'google')).get()
		).toMatchObject({ userId, email: 'quan@gmail.com', emailVerifiedAt: null });
	});
});

describe('re-entering the password and unlinking Google', () => {
	it('opens a 5-minute window on this session only', async () => {
		const { userId, sessionId } = await signUp('quan@example.org');
		const at = NOW + 100;
		const window = (now: number) => recentlyReauthenticated(db, { sessionId, userId, now });
		expect(window(at)).toBe(false);
		expect(
			await reauthenticate(db, { userId, sessionId, password: 'not the password', now: at })
		).toEqual({ ok: false, reason: 'wrong_password' });
		expect(window(at)).toBe(false);
		expect(
			await reauthenticate(db, { userId, sessionId, password: PASSWORD, now: at })
		).toEqual({ ok: true });
		expect(window(at + REAUTH_WINDOW_MS)).toBe(true);
		expect(window(at + REAUTH_WINDOW_MS + 1)).toBe(false);
		expect(recentlyReauthenticated(db, { sessionId: 'other', userId, now: at })).toBe(false);
		expect(accountView(db, userId, sessionId, at + 60_000)?.reauthSeconds).toBe(240);
		expect(
			await reauthenticate(db, { userId, sessionId: 'gone', password: PASSWORD, now: at })
		).toEqual({ ok: false, reason: 'session_gone' });
	});

	it('cannot re-enter a password the account does not have', async () => {
		const { userId, sessionId } = googleAccount();
		expect(
			await reauthenticate(db, { userId, sessionId, password: PASSWORD, now: NOW })
		).toEqual({ ok: false, reason: 'no_password' });
	});

	it('unlinks Google with the password, audited, and signs the other devices out', async () => {
		const { userId, sessionId } = await signUp('quan@example.org');
		linkGoogle(db, ctx, { userId, claims: claims(), now: NOW + 5 });
		const viaGoogle = googleSignIn(db, ADMINS, {
			claims: claims(),
			userAgent: null,
			now: NOW + 6
		});
		expect(viaGoogle.kind).toBe('signed_in');
		const unlink = (password: string) =>
			unlinkGoogle(db, ctx, { userId, sessionId, password, now: NOW + 10 });
		expect(await unlink('not the password')).toEqual({ ok: false, reason: 'wrong_password' });
		expect(await unlink(PASSWORD)).toEqual({ ok: true });
		expect(
			db
				.select()
				.from(session)
				.all()
				.map((row) => row.id)
		).toEqual([sessionId]);
		expect(actions()).toContain('account.google_unlinked');
		expect(sent.at(-1)).toMatchObject({
			kind: 'google_unlinked',
			message: { to: 'quan@example.org' }
		});
		expect(await unlink(PASSWORD)).toEqual({ ok: false, reason: 'not_linked' });
		// that Google account no longer signs in here
		expect(
			googleSignIn(db, ADMINS, { claims: claims(), userAgent: null, now: NOW + 20 }).kind
		).toBe('signup');
	});

	it('refuses to unlink the last way in', async () => {
		const { userId, sessionId } = googleAccount();
		expect(
			await unlinkGoogle(db, ctx, { userId, sessionId, password: PASSWORD, now: NOW + 10 })
		).toEqual({ ok: false, reason: 'last_method' });
		expect(db.select().from(identity).where(eq(identity.userId, userId)).all()).toHaveLength(1);
		expect(actions()).not.toContain('account.google_unlinked');
	});
});

describe('password reset', () => {
	it('lists every sign-in method in the confirmation mail', async () => {
		const { userId } = await signUp('quan@example.org');
		linkGoogle(db, ctx, { userId, claims: claims(), now: NOW + 5 });
		requestPasswordReset(db, ctx, { email: 'quan@example.org', now: NOW + 10 });
		const result = await completePasswordReset(db, ctx, {
			token: tokenOf('reset_password'),
			password: 'a brand new passphrase',
			now: NOW + 20
		});
		expect(result).toEqual({ ok: true, email: 'quan@example.org', userId });
		const mail = sent.at(-1);
		expect(mail?.kind).toBe('password_changed');
		expect(mail?.message.text).toContain('- Email and password (quan@example.org)');
		expect(mail?.message.text).toContain('- Google (quan@gmail.com)');
		expect(mail?.message.text).toContain('https://chess.example.org/en/me');
	});

	it('refuses a disabled account, even with a live link', async () => {
		const { userId } = await signUp('quan@example.org');
		requestPasswordReset(db, ctx, { email: 'quan@example.org', now: NOW + 10 });
		const token = tokenOf('reset_password');
		db.update(user).set({ disabled: true }).where(eq(user.id, userId)).run();
		expect(
			await completePasswordReset(db, ctx, {
				token,
				password: 'a brand new passphrase',
				now: NOW + 20
			})
		).toEqual({ ok: false, reason: 'token_invalid' });
		expect(actions()).not.toContain('account.password_reset');
	});
});

describe("a guardian's consent", () => {
	it('is missing under 18 until recorded, and never needed from 18 on', () => {
		const at = NOW; // 2027-01-15
		expect(
			guardianConsentMissing({ birthDate: '2010-01-01', guardianConsentAt: null }, at)
		).toBe(true);
		expect(guardianConsentMissing({ birthDate: '2010-01-01', guardianConsentAt: at }, at)).toBe(
			false
		);
		expect(
			guardianConsentMissing({ birthDate: '2009-01-15', guardianConsentAt: null }, at)
		).toBe(false);
		expect(guardianConsentMissing({ birthDate: 'garbage', guardianConsentAt: at }, at)).toBe(
			true
		);
	});

	it('mails the guardian a 72-hour single-use link and records the consent with its version', async () => {
		const { userId, sessionId } = await signUp('teen@example.org', MINOR);
		expect(sent.map((entry) => [entry.kind, entry.message.to])).toEqual([
			['signup', 'teen@example.org'],
			['guardian_consent', 'me@example.org']
		]);
		expect(sent[1].message.text).toContain('https://chess.example.org/en/guardian#');
		expect(sent[1].message.text).toContain('"Teen"');
		const token = tokenOf('guardian_consent');
		expect(
			db
				.select()
				.from(accountToken)
				.where(eq(accountToken.id, sha256Hex(token)))
				.get()
		).toMatchObject({
			userId,
			email: 'me@example.org',
			expiresAt: NOW + 1 + GUARDIAN_TOKEN_TTL_MS
		});
		expect(accountView(db, userId, sessionId, NOW + 2)?.guardian).toEqual({
			name: 'Mẹ',
			email: 'me@example.org',
			pending: true
		});
		expect(confirmGuardianConsent(db, { token, now: NOW + 1 + GUARDIAN_TOKEN_TTL_MS })).toEqual(
			{ ok: false, reason: 'token_invalid' }
		);
		expect(confirmGuardianConsent(db, { token, now: NOW + 10 })).toEqual({ ok: true });
		expect(confirmGuardianConsent(db, { token, now: NOW + 11 })).toEqual({
			ok: false,
			reason: 'token_invalid'
		});
		expect(db.select().from(user).where(eq(user.id, userId)).get()).toMatchObject({
			guardianConsentAt: NOW + 10,
			guardianConsentVersion: GUARDIAN_CONSENT_VERSION
		});
		expect(accountView(db, userId, sessionId, NOW + 12)?.guardian?.pending).toBe(false);
		expect(actions()).toContain('account.guardian_consent');
		expect(resendGuardianConsent(db, ctx, { userId, now: NOW + 20 })).toEqual({
			ok: false,
			reason: 'not_needed'
		});
	});

	it('resends a fresh link that replaces the old one, and none for an adult', async () => {
		const { userId } = await signUp('teen@example.org', MINOR);
		const first = tokenOf('guardian_consent');
		expect(resendGuardianConsent(db, ctx, { userId, now: NOW + 10 })).toEqual({ ok: true });
		const second = tokenOf('guardian_consent');
		expect(second).not.toBe(first);
		expect(confirmGuardianConsent(db, { token: first, now: NOW + 20 })).toEqual({
			ok: false,
			reason: 'token_invalid'
		});
		expect(confirmGuardianConsent(db, { token: second, now: NOW + 20 })).toEqual({ ok: true });

		const adult = await signUp('adult@example.org', {
			...ADULT,
			displayName: 'Adult',
			guardian: { name: 'Ignored', email: 'ignored@example.org' }
		});
		expect(db.select().from(user).where(eq(user.id, adult.userId)).get()).toMatchObject({
			guardianName: null,
			guardianEmail: null
		});
		expect(resendGuardianConsent(db, ctx, { userId: adult.userId, now: NOW })).toEqual({
			ok: false,
			reason: 'not_needed'
		});
	});

	it('refuses a link whose guardian is no longer the one on the account, or a disabled account', async () => {
		const { userId } = await signUp('teen@example.org', MINOR);
		const token = tokenOf('guardian_consent');
		db.update(user)
			.set({ guardianEmail: 'other@example.org' })
			.where(eq(user.id, userId))
			.run();
		expect(confirmGuardianConsent(db, { token, now: NOW + 10 })).toEqual({
			ok: false,
			reason: 'token_invalid'
		});
		db.update(user)
			.set({ guardianEmail: 'me@example.org', disabled: true })
			.where(eq(user.id, userId))
			.run();
		resendGuardianConsent(db, ctx, { userId, now: NOW + 20 });
		expect(sent.filter((entry) => entry.kind === 'guardian_consent')).toHaveLength(1);
	});

	it('asks the guardian of a Google sign-up too', () => {
		const started = googleSignIn(db, ADMINS, { claims: claims(), userAgent: null, now: NOW });
		if (started.kind !== 'signup') throw new Error(started.kind);
		const self = completeGoogleSignup(db, ADMINS, ctx, {
			guardianMailAllowed: () => true,
			...MINOR,
			guardian: { name: 'Mẹ', email: 'QUAN@gmail.com' },
			token: started.pendingToken,
			userAgent: null,
			now: NOW + 1
		});
		expect(self).toEqual({ ok: false, reason: 'guardian_self' });
		const created = completeGoogleSignup(db, ADMINS, ctx, {
			guardianMailAllowed: () => true,
			...MINOR,
			token: started.pendingToken,
			userAgent: null,
			now: NOW + 1
		});
		expect(created.ok).toBe(true);
		expect(sent.map((entry) => [entry.kind, entry.message.to])).toEqual([
			['guardian_consent', 'me@example.org']
		]);
	});

	it("compares mailboxes, not spellings, against the player's own addresses", async () => {
		expect(canonicalMailbox(' Teen.Ager+chess@GoogleMail.com ')).toBe('teenager@gmail.com');
		expect(canonicalMailbox('teen.ager+chess@example.org')).toBe('teen.ager@example.org');
		const own = (email: string) =>
			completeSignup(db, ADMINS, ctx, {
				guardianMailAllowed: () => true,
				...MINOR,
				guardian: { name: 'Mẹ', email },
				token: tokenOf('signup'),
				password: PASSWORD,
				userAgent: null,
				now: NOW + 1
			});
		requestSignup(db, ctx, { email: 'teen.ager@gmail.com', now: NOW });
		for (const email of ['TeenAger+mum@googlemail.com', 't.e.e.n.a.g.e.r@gmail.com']) {
			expect(await own(email)).toEqual({ ok: false, reason: 'guardian_self' });
		}
	});

	it('refuses the consent from an address the player linked to the account after sign-up', async () => {
		const { userId } = await signUp('teen@example.org', {
			...MINOR,
			guardian: { name: 'Mẹ', email: 'my.second@gmail.com' }
		});
		const token = tokenOf('guardian_consent');
		linkGoogle(db, ctx, {
			userId,
			claims: claims({ email: 'mysecond+x@gmail.com' }),
			now: NOW + 5
		});
		expect(confirmGuardianConsent(db, { token, now: NOW + 10 })).toEqual({
			ok: false,
			reason: 'guardian_own_address'
		});
		expect(
			db.select().from(user).where(eq(user.id, userId)).get()?.guardianConsentAt
		).toBeNull();
		expect(actions()).not.toContain('account.guardian_consent');
	});

	it('skips the consent mail silently when the guardian address had its share, and resends later', async () => {
		requestSignup(db, ctx, { email: 'teen@example.org', now: NOW });
		const asked: string[] = [];
		const created = await completeSignup(db, ADMINS, ctx, {
			guardianMailAllowed: (email) => {
				asked.push(email);
				return false;
			},
			...MINOR,
			token: tokenOf('signup'),
			password: PASSWORD,
			userAgent: null,
			now: NOW + 1
		});
		expect(created.ok).toBe(true);
		expect(asked).toEqual(['me@example.org']);
		expect(sent.filter((entry) => entry.kind === 'guardian_consent')).toEqual([]);
		if (!created.ok) throw new Error(created.reason);
		expect(resendGuardianConsent(db, ctx, { userId: created.userId, now: NOW + 10 })).toEqual({
			ok: true
		});
		expect(sent.filter((entry) => entry.kind === 'guardian_consent')).toHaveLength(1);
	});
});
