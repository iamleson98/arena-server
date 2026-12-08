import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { authLimits } from '../../src/lib/server/auth/rate-limit.ts';
import { closeDb, db } from '../../src/lib/server/db/index.ts';
import { migrateDb } from '../../src/lib/server/db/migrate.ts';
import { session, user } from '../../src/lib/server/db/schema.ts';
import { Browser } from './browser.ts';
import { AUTH_CODE, ORIGIN, stubAuthEnv, stubLichess } from './harness.ts';

beforeEach(() => {
	stubAuthEnv({ DATABASE_PATH: ':memory:' });
	closeDb();
	migrateDb(db());
});
afterEach(() => {
	closeDb();
	vi.unstubAllEnvs();
	vi.unstubAllGlobals();
	for (const limiter of Object.values(authLimits)) limiter.reset();
});

/** Login then callback in one browser, against the scripted Lichess. */
async function signIn(browser: Browser, returnTo = '/standings') {
	const started = await browser.request(`/auth/login?returnTo=${encodeURIComponent(returnTo)}`);
	const lichessUrl = new URL(started.response.headers.get('location') ?? '');
	const state = lichessUrl.searchParams.get('state');
	const finished = await browser.request(`/auth/callback?code=${AUTH_CODE}&state=${state}`);
	return { started, finished, lichessUrl };
}

const me = async (browser: Browser) =>
	(await (await browser.request('/api/me', { navigate: false })).response.json()) as {
		authenticated: boolean;
		user: { lichessId: string } | null;
	};

describe('sign in, stay signed in, sign out: the real hook and route handlers with a cookie jar', () => {
	it('walks login, callback, /api/me, pages, polling and logout', async () => {
		const lichess = stubLichess();
		const browser = new Browser();

		expect((await me(browser)).authenticated).toBe(false);

		const { started, finished, lichessUrl } = await signIn(browser);
		expect(started.response.status).toBe(303);
		expect(`${lichessUrl.origin}${lichessUrl.pathname}`).toBe('https://lichess.org/oauth');
		const [oauthCookie] = started.setCookies;
		expect(oauthCookie).toMatch(
			/^__Host-oauth=[A-Za-z0-9_-]{43}; Path=\/; Max-Age=600; HttpOnly; Secure; SameSite=Lax$/
		);

		expect(finished.response.status).toBe(303);
		expect(finished.response.headers.get('location')).toBe('/standings');
		expect(finished.response.headers.get('cache-control')).toBe('no-store');
		const sessionCookie = finished.setCookies.find((cookie) =>
			cookie.startsWith('__Host-session=')
		);
		expect(sessionCookie).toMatch(
			/^__Host-session=[A-Za-z0-9_-]{43}; Path=\/; Max-Age=7776000; HttpOnly; Secure; SameSite=Lax$/
		);
		expect(
			finished.setCookies.some((cookie) => /^__Host-oauth=; .*Max-Age=0/.test(cookie))
		).toBe(true);
		expect(browser.jar.has('__Host-oauth')).toBe(false);
		const token = browser.jar.get('__Host-session') ?? '';
		expect(lichess.paths()).toEqual([
			'POST /api/token',
			'GET /api/account',
			'DELETE /api/token'
		]);

		// reload keeps the session, polls and pages never re-send the cookie
		expect(await me(browser)).toMatchObject({
			authenticated: true,
			user: { lichessId: 'magnus' }
		});
		for (let i = 0; i < 5; i++) await me(browser);
		const page = await browser.request('/standings');
		expect(page.response.headers.get('cache-control')).toBe('no-store');
		await browser.request('/api/time', { navigate: false });
		for (const visit of browser.visits.filter((v) => !v.path.startsWith('/auth/'))) {
			expect(visit.setCookies.join('\n'), visit.path).not.toContain(token);
			expect(visit.setCookies, visit.path).toEqual([]);
		}

		// sign out: same-origin form post, cookie cleared, session gone for good
		const out = await browser.request('/auth/logout', {
			method: 'POST',
			form: { returnTo: '/' }
		});
		expect(out.response.status).toBe(303);
		expect(out.setCookies).toEqual([
			expect.stringMatching(/^__Host-session=; Path=\/; Max-Age=0; HttpOnly; Secure/)
		]);
		expect(browser.jar.size).toBe(0);
		expect(db().select().from(session).all()).toEqual([]);
		expect((await me(browser)).authenticated).toBe(false);
		// the old cookie value is worthless even if somebody kept it
		browser.jar.set('__Host-session', token);
		expect((await me(browser)).authenticated).toBe(false);
	});

	it('signs out every device with logout-all', async () => {
		stubLichess();
		const laptop = new Browser();
		const phone = new Browser();
		await signIn(laptop);
		await signIn(phone);
		expect(db().select().from(session).all()).toHaveLength(2);
		expect((await me(phone)).authenticated).toBe(true);

		const out = await laptop.request('/auth/logout-all', { method: 'POST', form: {} });
		expect(out.response.status).toBe(303);
		expect((await me(laptop)).authenticated).toBe(false);
		expect((await me(phone)).authenticated).toBe(false);
		expect(db().select().from(session).all()).toEqual([]);
	});

	it('signs a user out on the next request once Lichess has flagged them (sync wrote the flag)', async () => {
		stubLichess();
		const browser = new Browser();
		await signIn(browser);
		expect((await me(browser)).authenticated).toBe(true);
		db().update(user).set({ tosViolation: true }).run();
		const next = await browser.request('/api/me', { navigate: false });
		expect(await next.response.json()).toMatchObject({ authenticated: false });
		// a background poll does not forget the cookie; the next navigation does
		expect(next.setCookies).toEqual([]);
		expect(db().select().from(session).all()).toEqual([]);
		const page = await browser.request('/standings', { navigate: true });
		expect(page.setCookies).toEqual([expect.stringMatching(/^__Host-session=; .*Max-Age=0/)]);
	});

	it('refuses a cross-origin logout and keeps the session', async () => {
		stubLichess();
		const browser = new Browser();
		await signIn(browser);
		const forged = await browser.request('/auth/logout', {
			method: 'POST',
			form: {},
			origin: 'https://evil.example'
		});
		expect(forged.response.status).toBe(403);
		expect(db().select().from(session).all()).toHaveLength(1);
		expect(ORIGIN).toBe('https://chess.example.org');
	});
});
