import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Mail goes to memory: the links (and their tokens) are read from here, as a person would read
// their inbox.
const outbox = vi.hoisted(() => ({ mails: [] as { kind: string; to: string; text: string }[] }));
vi.mock('../../src/lib/server/mail/mailer.ts', () => ({
	mailer: () => ({
		send: (kind: string, message: { to: string; text: string }) =>
			void outbox.mails.push({ kind, to: message.to, text: message.text }),
		idle: async () => {}
	}),
	createMailer: () => {
		throw new Error('not in tests');
	}
}));

import { authLimits, signinBackoff } from '../../src/lib/server/auth/rate-limit.ts';
import { closeDb, db } from '../../src/lib/server/db/index.ts';
import { migrateDb } from '../../src/lib/server/db/migrate.ts';
import { auditLog, identity, session, user } from '../../src/lib/server/db/schema.ts';
import { Browser } from './browser.ts';
import { CLIENT_ID, CLIENT_SECRET, GOOGLE_CODE, fakeGoogle } from './google.ts';
import { ORIGIN, stubAuthEnv } from './harness.ts';

const PASSWORD = 'correct horse battery';
const ADULT = { birthDate: '2000-05-01', acceptRules: 'on' };

let secrets: string;
beforeEach(() => {
	outbox.mails.length = 0;
	secrets = mkdtempSync(path.join(tmpdir(), 'arena-auth-flow-'));
	const secretFile = path.join(secrets, 'google');
	writeFileSync(secretFile, CLIENT_SECRET);
	stubAuthEnv({
		DATABASE_PATH: ':memory:',
		GOOGLE_CLIENT_ID: CLIENT_ID,
		GOOGLE_CLIENT_SECRET_FILE: secretFile,
		GOOGLE_REDIRECT_URL: `${ORIGIN}/auth/google/callback`
	});
	closeDb();
	migrateDb(db());
});
afterEach(() => {
	closeDb();
	vi.unstubAllEnvs();
	vi.unstubAllGlobals();
	for (const limiter of Object.values(authLimits)) limiter.reset();
	signinBackoff.reset();
	rmSync(secrets, { recursive: true, force: true });
});

/** The token of the newest mail of `kind` to `to`. */
function linkToken(kind: string, to: string): string {
	const mail = outbox.mails.filter((entry) => entry.kind === kind && entry.to === to).at(-1);
	const match = /#([A-Za-z0-9_-]{43})/.exec(mail?.text ?? '');
	if (!match) throw new Error(`no ${kind} link for ${to}`);
	return match[1];
}

const post = (browser: Browser, path: string, form: Record<string, string>, ip?: string) =>
	browser.request(path, { method: 'POST', form, ...(ip ? { ip } : {}) });

type ActionBody = { type: string; status?: number; data: Record<string, unknown> | null };
const body = async (visit: { response: Response }) =>
	(await visit.response.clone().json()) as ActionBody;
const formError = async (visit: { response: Response }, field = '') =>
	((await body(visit)).data?.errors as Record<string, string[]> | undefined)?.[field]?.[0];

const me = async (browser: Browser) =>
	(await (await browser.request('/api/me', { navigate: false })).response.json()) as {
		authenticated: boolean;
		user: { displayName: string; emailVerified: boolean } | null;
	};

async function signUp(browser: Browser, email: string, displayName: string) {
	await post(browser, '/signup?/request', { email });
	return post(browser, '/signup?/finish', {
		token: linkToken('signup', email.toLowerCase()),
		displayName,
		...ADULT,
		password: PASSWORD,
		confirm: PASSWORD
	});
}

const signIn = (browser: Browser, email: string, password = PASSWORD, ip?: string) =>
	post(browser, '/signin', { email, password, returnTo: '/standings' }, ip);

describe('accounts end to end: the real hook, actions and routes with a cookie jar', () => {
	it('signs up, signs in, changes the email, resets the password and ends the old sessions', async () => {
		const laptop = new Browser();
		expect((await me(laptop)).authenticated).toBe(false);

		// step one: the same answer for any address; the link arrives by mail
		const requested = await post(laptop, '/signup?/request', { email: 'Quan@Example.org' });
		expect(await body(requested)).toEqual({ type: 'success', data: { sent: true } });
		expect(requested.setCookies).toEqual([]);
		expect(outbox.mails.map((mail) => [mail.kind, mail.to])).toEqual([
			['signup', 'quan@example.org']
		]);
		expect(outbox.mails[0].text).toContain(`${ORIGIN}/signup#`);

		// step two: profile and password; the new account is signed in on the spot
		const finished = await post(laptop, '/signup?/finish', {
			token: linkToken('signup', 'quan@example.org'),
			displayName: 'Quân Hậu',
			...ADULT,
			password: PASSWORD,
			confirm: PASSWORD
		});
		expect(finished.response.status).toBe(303);
		expect(finished.response.headers.get('location')).toBe('/me');
		expect(finished.response.headers.get('cache-control')).toBe('no-store');
		expect(finished.setCookies).toEqual([
			expect.stringMatching(
				/^__Host-session=[A-Za-z0-9_-]{43}; Path=\/; Max-Age=\d+; HttpOnly; Secure; SameSite=Lax$/
			)
		]);
		expect(await me(laptop)).toMatchObject({
			authenticated: true,
			user: { displayName: 'Quân Hậu', emailVerified: true }
		});
		const account = await laptop.request('/api/me/account', { navigate: false });
		expect(account.response.headers.get('cache-control')).toBe('no-store');
		expect(await account.response.json()).toMatchObject({
			account: { displayName: 'Quân Hậu', email: 'quan@example.org', hasPassword: true }
		});

		// a second device signs in with the password
		const phone = new Browser();
		const signedIn = await signIn(phone, 'quan@example.org');
		expect(signedIn.response.status).toBe(303);
		expect(signedIn.response.headers.get('location')).toBe('/standings');
		expect((await me(phone)).authenticated).toBe(true);

		// the sign-in email moves once the new address confirms its link
		const change = await post(laptop, '/me?/changeEmail', {
			newEmail: 'hau@example.org',
			currentPassword: PASSWORD
		});
		expect(await body(change)).toEqual({ type: 'success', data: { emailSent: true } });
		const confirmed = await post(new Browser(), '/verify', {
			token: linkToken('change_email', 'hau@example.org')
		});
		expect(await body(confirmed)).toEqual({ type: 'success', data: { confirmed: true } });
		expect((await signIn(new Browser(), 'quan@example.org')).response.status).toBe(400);
		expect((await signIn(new Browser(), 'hau@example.org')).response.status).toBe(303);

		// a reset from a third browser: every session of the account ends
		const kiosk = new Browser();
		await post(kiosk, '/reset?/request', { email: 'hau@example.org' });
		const reset = await post(kiosk, '/reset?/finish', {
			token: linkToken('reset_password', 'hau@example.org'),
			password: 'a brand new passphrase',
			confirm: 'a brand new passphrase'
		});
		expect(await body(reset)).toEqual({ type: 'success', data: { reset: true } });
		expect((await me(laptop)).authenticated).toBe(false);
		expect((await me(phone)).authenticated).toBe(false);
		expect(db().select().from(session).all()).toEqual([]);
		expect((await signIn(new Browser(), 'hau@example.org')).response.status).toBe(400);
		expect(
			(await signIn(new Browser(), 'hau@example.org', 'a brand new passphrase')).response
				.status
		).toBe(303);

		// the used links are worth nothing now
		const replay = await post(new Browser(), '/reset?/finish', {
			token: linkToken('reset_password', 'hau@example.org'),
			password: 'yet another passphrase',
			confirm: 'yet another passphrase'
		});
		expect(await formError(replay)).toMatch(/hết hạn hoặc đã được dùng/);

		const actions = db()
			.select({ action: auditLog.action })
			.from(auditLog)
			.all()
			.map((row) => row.action);
		expect(actions).toEqual(
			expect.arrayContaining([
				'account.signup',
				'account.email_change_requested',
				'account.email_changed',
				'account.password_reset'
			])
		);
	});

	it('changes the password on /me: this device stays signed in with a new cookie, others end', async () => {
		const laptop = new Browser();
		await signUp(laptop, 'quan@example.org', 'Quan');
		const before = laptop.jar.get('__Host-session');
		const phone = new Browser();
		await signIn(phone, 'quan@example.org');

		const wrong = await post(laptop, '/me?/changePassword', {
			currentPassword: 'not my password',
			password: 'a brand new passphrase',
			confirm: 'a brand new passphrase'
		});
		expect(await formError(wrong, 'currentPassword')).toBe('Mật khẩu hiện tại không đúng.');

		const changed = await post(laptop, '/me?/changePassword', {
			currentPassword: PASSWORD,
			password: 'a brand new passphrase',
			confirm: 'a brand new passphrase'
		});
		expect(await body(changed)).toEqual({ type: 'success', data: { passwordChanged: true } });
		expect(laptop.jar.get('__Host-session')).not.toBe(before);
		expect((await me(laptop)).authenticated).toBe(true);
		expect((await me(phone)).authenticated).toBe(false);
	});

	it('answers every sign-up, reset and sign-in attempt alike, whether or not the account exists', async () => {
		await signUp(new Browser(), 'taken@example.org', 'Taken');
		const answers = [];
		for (const email of ['taken@example.org', 'unknown@example.org']) {
			answers.push(await body(await post(new Browser(), '/signup?/request', { email })));
			answers.push(await body(await post(new Browser(), '/reset?/request', { email })));
			const wrong = await signIn(new Browser(), email, 'not the password');
			answers.push({ status: wrong.response.status, error: await formError(wrong) });
		}
		expect(answers.slice(0, 3)).toEqual(answers.slice(3));
		expect(answers[2]).toEqual({
			status: 400,
			error: 'Email hoặc mật khẩu không đúng.'
		});
	});

	it('locks an address out after repeated failures, known or not, and lets the right one in after', async () => {
		await signUp(new Browser(), 'quan@example.org', 'Quan');
		for (const email of ['quan@example.org', 'ghost@example.org']) {
			for (let attempt = 0; attempt < 6; attempt++) {
				expect(
					(await signIn(new Browser(), email, 'wrong password!')).response.status
				).toBe(400);
			}
			const locked = await signIn(new Browser(), email, 'wrong password!');
			expect(locked.response.status).toBe(429);
			expect((await body(locked)).data?.retryAfterSeconds).toBe(30);
		}
		// even the right password waits for the lockout to end
		expect((await signIn(new Browser(), 'quan@example.org')).response.status).toBe(429);
		signinBackoff.reset();
		expect((await signIn(new Browser(), 'quan@example.org')).response.status).toBe(303);
	});

	it('rate limits mail per address silently and per client loudly', async () => {
		for (let i = 0; i < 5; i++) {
			const answer = await post(new Browser(), '/reset?/request', {
				email: 'any@example.org'
			});
			expect((await body(answer)).type).toBe('success');
		}
		// over the per-address limit nothing more is queued, and the answer does not change
		await signUp(new Browser(), 'many@example.org', 'Many');
		outbox.mails.length = 0;
		for (let i = 0; i < 5; i++) {
			await post(
				new Browser(),
				'/signup?/request',
				{ email: 'many@example.org' },
				'198.51.100.9'
			);
		}
		expect(outbox.mails.length).toBeLessThanOrEqual(3);
		const flood = [];
		for (let i = 0; i < 12; i++) {
			flood.push(
				(
					await post(
						new Browser(),
						'/reset?/request',
						{ email: `x${i}@example.org` },
						'192.0.2.1'
					)
				).response.status
			);
		}
		expect(flood).toContain(429);
	});

	it('refuses every account form posted from another site (CSRF)', async () => {
		const browser = new Browser();
		await signUp(browser, 'quan@example.org', 'Quan');
		for (const [target, form] of [
			['/signin', { email: 'quan@example.org', password: PASSWORD }],
			['/signup?/request', { email: 'victim@example.org' }],
			['/reset?/request', { email: 'quan@example.org' }],
			['/me?/changeEmail', { newEmail: 'evil@example.org', currentPassword: PASSWORD }],
			[
				'/me?/changePassword',
				{ currentPassword: PASSWORD, password: 'x'.repeat(12), confirm: 'x'.repeat(12) }
			],
			['/auth/google', { returnTo: '/' }],
			['/auth/logout-all', {}]
		] as const) {
			const forged = await browser.request(target, {
				method: 'POST',
				form,
				origin: 'https://evil.example'
			});
			expect(forged.response.status, target).toBe(403);
		}
		expect(outbox.mails.map((mail) => mail.kind)).toEqual(['signup']);
		expect((await me(browser)).authenticated).toBe(true);
	});

	it('refuses /me changes without a session', async () => {
		const stranger = new Browser();
		const answer = await post(stranger, '/me?/changePassword', {
			currentPassword: PASSWORD,
			password: 'a brand new passphrase',
			confirm: 'a brand new passphrase'
		});
		expect(answer.response.status).toBe(401);
		expect(
			(await stranger.request('/api/me/account', { navigate: false })).response.status
		).toBe(401);
	});

	it('signs out every device with logout-all', async () => {
		const laptop = new Browser();
		await signUp(laptop, 'quan@example.org', 'Quan');
		const phone = new Browser();
		await signIn(phone, 'quan@example.org');
		const out = await post(laptop, '/auth/logout-all', {});
		expect(out.response.status).toBe(303);
		expect((await me(laptop)).authenticated).toBe(false);
		expect((await me(phone)).authenticated).toBe(false);
	});

	it('signs up with Google: a display name is chosen first, and nothing links by email', async () => {
		await signUp(new Browser(), 'magnus@example.org', 'Magnus');
		const google = fakeGoogle();
		vi.stubGlobal('fetch', google.fetch);
		const browser = new Browser();
		const started = await post(browser, '/auth/google', { returnTo: '/en/standings' });
		expect(started.response.status).toBe(303);
		const authorize = started.response.headers.get('location') ?? '';
		expect(authorize.startsWith('https://accounts.google.com/o/oauth2/v2/auth?')).toBe(true);
		google.rememberNonce(authorize);
		const state = new URL(authorize).searchParams.get('state');

		const back = await browser.request(
			`/auth/google/callback?code=${encodeURIComponent(GOOGLE_CODE)}&state=${state}`
		);
		expect(back.response.status).toBe(303);
		expect(back.response.headers.get('location')).toBe('/en/signup/google');
		expect(browser.jar.has('__Host-signup')).toBe(true);
		expect(browser.jar.has('__Host-oauth')).toBe(false);
		expect(browser.jar.has('__Host-session')).toBe(false);
		// the Google address belongs to a password account: it was not linked to it
		expect(db().select().from(identity).all()).toHaveLength(1);

		const taken = await post(browser, '/signup/google', { displayName: 'magnus', ...ADULT });
		expect(await formError(taken, 'displayName')).toBe(
			'Tên này đã có người dùng. Chọn tên khác.'
		);
		const done = await post(browser, '/signup/google', { displayName: 'Magnus G', ...ADULT });
		expect(done.response.status).toBe(303);
		expect(browser.jar.has('__Host-signup')).toBe(false);
		expect(await me(browser)).toMatchObject({
			authenticated: true,
			user: { displayName: 'Magnus G', emailVerified: true }
		});
		expect(db().select().from(user).all()).toHaveLength(2);

		// the next Google sign-in goes straight in
		const again = new Browser();
		const restart = await post(again, '/auth/google', { returnTo: '/standings' });
		const url = restart.response.headers.get('location') ?? '';
		google.rememberNonce(url);
		const signedIn = await again.request(
			`/auth/google/callback?code=${encodeURIComponent(GOOGLE_CODE)}&state=${new URL(url).searchParams.get('state')}`
		);
		expect(signedIn.response.headers.get('location')).toBe('/standings');
		expect((await me(again)).user?.displayName).toBe('Magnus G');
	});

	it('links Google only from a signed-in /me, explicitly', async () => {
		const google = fakeGoogle();
		vi.stubGlobal('fetch', google.fetch);
		const anonymous = await post(new Browser(), '/auth/google', {
			purpose: 'link',
			returnTo: '/me'
		});
		expect(anonymous.response.headers.get('location')).toBe(
			'/auth/error?reason=invalid_request'
		);

		const browser = new Browser();
		await signUp(browser, 'quan@example.org', 'Quan');
		const started = await post(browser, '/auth/google', { purpose: 'link', returnTo: '/me' });
		const url = started.response.headers.get('location') ?? '';
		google.rememberNonce(url);
		const back = await browser.request(
			`/auth/google/callback?code=${encodeURIComponent(GOOGLE_CODE)}&state=${new URL(url).searchParams.get('state')}`
		);
		expect(back.response.headers.get('location')).toBe('/me');
		const account = await browser.request('/api/me/account', { navigate: false });
		expect(await account.response.json()).toMatchObject({
			account: { google: { email: 'magnus@example.org' } }
		});
		expect(outbox.mails.at(-1)?.kind).toBe('google_linked');
	});
});
