import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { authLimits } from '../../src/lib/server/auth/rate-limit.ts';
import { sha256Hex } from '../../src/lib/server/auth/crypto.ts';
import { createSession } from '../../src/lib/server/auth/sessions.ts';
import { closeDb, db } from '../../src/lib/server/db/index.ts';
import { migrateDb } from '../../src/lib/server/db/migrate.ts';
import { oauthState, session, user } from '../../src/lib/server/db/schema.ts';
import { Lane } from '../../src/lib/server/lichess/lane.ts';
import { GET as me } from '../../src/routes/api/me/+server.ts';
import { GET as callback } from '../../src/routes/auth/callback/+server.ts';
import { GET as login } from '../../src/routes/auth/login/+server.ts';
import { POST as logoutAll } from '../../src/routes/auth/logout-all/+server.ts';
import { POST as logout } from '../../src/routes/auth/logout/+server.ts';
import {
	AUTH_CODE,
	ORIGIN,
	expectRedirect,
	stubLichess,
	json,
	makeEvent,
	runHandler,
	seedUser,
	stubAuthEnv,
	type EventInit
} from './harness.ts';

const SESSION_OPTIONS = { path: '/', httpOnly: true, secure: true, sameSite: 'lax' };
const SAME_ORIGIN = { origin: ORIGIN, 'sec-fetch-site': 'same-origin' };

beforeEach(() => {
	stubAuthEnv({ DATABASE_PATH: ':memory:' });
	closeDb();
	migrateDb(db());
});
afterEach(() => {
	vi.useRealTimers();
	closeDb();
	vi.unstubAllEnvs();
	vi.unstubAllGlobals();
	for (const limiter of Object.values(authLimits)) limiter.reset();
});

/** Runs `/auth/login` and returns what the browser holds afterwards. */
async function startLogin(returnTo?: string, init: Partial<EventInit> = {}) {
	const query = returnTo === undefined ? '' : `?returnTo=${encodeURIComponent(returnTo)}`;
	const made = makeEvent({ url: `${ORIGIN}/auth/login${query}`, ...init });
	const result = expectRedirect(await runHandler(login, made.event));
	const url = new URL(result.location);
	return {
		...made,
		result,
		url,
		state: url.searchParams.get('state') ?? '',
		binder: made.set[0]?.value ?? ''
	};
}

async function finishLogin(
	state: string,
	binder: string | null,
	lichess = stubLichess(),
	init: Partial<EventInit> = {}
) {
	const made = makeEvent({
		url: `${ORIGIN}/auth/callback?code=${AUTH_CODE}&state=${state}`,
		headers: binder === null ? {} : { cookie: `__Host-oauth=${binder}` },
		route: '/auth/callback',
		...init
	});
	const result = await runHandler(callback, made.event);
	return { ...made, result, lichess };
}

function openSession(id = 'magnus', admin = false) {
	seedUser(db(), id);
	const { token } = createSession(db(), {
		userId: id,
		admin,
		userAgent: null,
		now: Date.now()
	});
	return token;
}

describe('GET /auth/login', () => {
	it('redirects to Lichess with PKCE and sets the binding cookie', async () => {
		const { result, url, set, state, binder } = await startLogin('/standings');
		expect(result.status).toBe(303);
		expect(`${url.origin}${url.pathname}`).toBe('https://lichess.org/oauth');
		expect(url.searchParams.get('redirect_uri')).toBe(`${ORIGIN}/auth/callback`);
		expect(url.searchParams.get('code_challenge_method')).toBe('S256');
		expect(url.searchParams.has('scope')).toBe(false);
		expect(set).toHaveLength(1);
		expect(set[0].name).toBe('__Host-oauth');
		expect(set[0].options).toEqual({ ...SESSION_OPTIONS, maxAge: 600 });
		expect(binder).toMatch(/^[A-Za-z0-9_-]{43}$/);
		expect(binder).not.toBe(state);
		expect(result.location).not.toContain(binder);
		expect(db().select().from(oauthState).get()?.redirectTo).toBe('/standings');
	});

	it.each([
		['//evil.com'],
		['/\\evil'],
		['https://evil.example/'],
		['%2F%2Fevil.com'],
		['/%2F/evil.com'],
		['/%5Cevil.com'],
		['/..//evil.com'],
		['javascript:alert(1)']
	])('never stores the unsafe returnTo %s', async (returnTo) => {
		await startLogin(returnTo);
		expect(db().select().from(oauthState).get()?.redirectTo).toBe('/');
	});

	it('sends a signed-in browser straight to a safe returnTo without opening a flow', async () => {
		const made = makeEvent({
			url: `${ORIGIN}/auth/login?returnTo=${encodeURIComponent('//evil.com')}`,
			locals: { user: { lichessId: 'magnus' } as never }
		});
		expect(expectRedirect(await runHandler(login, made.event)).location).toBe('/');
		expect(db().select().from(oauthState).all()).toEqual([]);
		expect(made.set).toEqual([]);
	});

	it('rate limits per client (30 burst, generous for shared carrier addresses), then 429 with Retry-After', async () => {
		for (let i = 0; i < 30; i++) await startLogin();
		const made = makeEvent({ url: `${ORIGIN}/auth/login` });
		const limited = await runHandler(login, made.event);
		expect(limited.kind).toBe('response');
		if (limited.kind !== 'response') return;
		expect(limited.response.status).toBe(429);
		expect(Number(limited.response.headers.get('retry-after'))).toBeGreaterThan(0);
		expect(made.set).toEqual([]);
		// another client is not affected; neither is the table of states
		expect((await startLogin(undefined, { ip: '198.51.100.9' })).result.status).toBe(303);
		expect(db().select().from(oauthState).all()).toHaveLength(31);
	});

	it('refuses an unknown client address in production: 400, no state, no cookie, no shared bucket', async () => {
		for (let i = 0; i < 3; i++) {
			const made = makeEvent({ url: `${ORIGIN}/auth/login`, ip: null });
			const refused = await runHandler(login, made.event);
			expect(refused.kind === 'response' && refused.response.status).toBe(400);
			expect(made.set).toEqual([]);
		}
		expect(db().select().from(oauthState).all()).toEqual([]);
		expect((await startLogin()).result.status).toBe(303); // others are not affected
	});

	it('tolerates an unknown address on the insecure dev server', async () => {
		stubAuthEnv({
			DATABASE_PATH: ':memory:',
			NODE_ENV: 'development',
			ORIGIN: 'http://localhost:3003',
			AUTH_INSECURE_DEV_COOKIES: 'true'
		});
		const made = makeEvent({ url: 'http://localhost:3003/auth/login', ip: null });
		const started = expectRedirect(await runHandler(login, made.event));
		expect(started.status).toBe(303);
		expect(made.set[0].name).toBe('dev-oauth');
		expect(made.set[0].options).toMatchObject({
			secure: false,
			httpOnly: true,
			sameSite: 'lax'
		});
	});

	it('refuses with 503 and Retry-After when too many sign-ins are pending', async () => {
		vi.stubEnv('AUTH_MAX_PENDING_STATES', '2');
		await startLogin();
		await startLogin();
		const made = makeEvent({ url: `${ORIGIN}/auth/login` });
		const busy = await runHandler(login, made.event);
		expect(busy.kind === 'response' && busy.response.status).toBe(503);
		expect(busy.kind === 'response' && busy.response.headers.get('retry-after')).toBe('30');
		expect(made.set).toEqual([]);
		expect(db().select().from(oauthState).all()).toHaveLength(2);
	});

	it('sends the player to the error page while Lichess is rate limiting us (lane paused)', async () => {
		const lane = new Lane({
			userAgent: 'test (a@b.c)',
			fetch: () => Promise.reject(new Error('x'))
		});
		lane.reportRateLimited(60_000);
		const made = makeEvent({ url: `${ORIGIN}/auth/login` });
		expect(expectRedirect(await runHandler(login, made.event)).location).toBe(
			'/auth/error?reason=lichess_unavailable'
		);
		expect(made.set).toEqual([]);
		expect(db().select().from(oauthState).all()).toEqual([]);
		lane.close();
	});

	it('answers a broken environment with the not-configured error page', async () => {
		vi.stubEnv('LICHESS_CLIENT_ID', '');
		const made = makeEvent({ url: `${ORIGIN}/auth/login` });
		expect(expectRedirect(await runHandler(login, made.event)).location).toBe(
			'/auth/error?reason=not_configured'
		);
		expect(made.set).toEqual([]);
	});
});

describe('GET /auth/callback', () => {
	it('signs in: session cookie, binding cookie removed, code and state gone from the redirect', async () => {
		const start = await startLogin('/standings?tab=1');
		const { result, set, deleted, lichess } = await finishLogin(start.state, start.binder);

		const redirectTo = expectRedirect(result);
		expect(redirectTo).toMatchObject({ status: 303, location: '/standings?tab=1' });
		expect(lichess.paths()).toEqual([
			'POST /api/token',
			'GET /api/account',
			'DELETE /api/token'
		]);

		expect(set).toHaveLength(1);
		expect(set[0].name).toBe('__Host-session');
		expect(set[0].options).toMatchObject(SESSION_OPTIONS);
		expect(set[0].options).not.toHaveProperty('domain');
		const token = set[0].value ?? '';
		expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
		expect(deleted).toHaveLength(1);
		expect(deleted[0]).toMatchObject({ name: '__Host-oauth', options: SESSION_OPTIONS });

		const rows = db().select().from(session).all();
		expect(rows).toHaveLength(1);
		expect(rows[0].id).toBe(sha256Hex(token));
		expect(rows[0].ipHash).toBeNull();
		expect(set[0].options.maxAge).toBe(90 * 24 * 3600);
		expect(JSON.stringify(rows)).not.toContain(token);
		expect(db().select().from(user).get()).toMatchObject({ lichessId: 'magnus' });
	});

	it('replaces the session the browser already had', async () => {
		const old = openSession('hikaru');
		const start = await startLogin('/', { locals: {} });
		const finished = await finishLogin(start.state, start.binder, stubLichess(), {
			locals: { session: { id: sha256Hex(old) } as never }
		});
		expectRedirect(finished.result);
		const rows = db().select().from(session).all();
		expect(rows).toHaveLength(1);
		expect(rows[0].userId).toBe('magnus');
	});

	it('refuses a replayed callback', async () => {
		const start = await startLogin();
		await finishLogin(start.state, start.binder);
		const replay = await finishLogin(start.state, start.binder);
		expect(expectRedirect(replay.result).location).toBe('/auth/error?reason=state_invalid');
		expect(replay.set).toEqual([]);
		expect(replay.lichess.calls).toEqual([]);
	});

	it('refuses a callback from a browser that did not start the sign-in, and ends that sign-in', async () => {
		const attacker = await startLogin();
		for (const binder of [null, attacker.binder, 'x'.repeat(43)]) {
			const victim = await startLogin();
			const finished = await finishLogin(victim.state, binder);
			expect(expectRedirect(finished.result).location).toBe(
				'/auth/error?reason=state_invalid'
			);
			expect(finished.lichess.calls).toEqual([]);
			expect(finished.set).toEqual([]);
			// the state is burned: even the browser that started it cannot finish it
			const retry = await finishLogin(victim.state, victim.binder);
			expect(expectRedirect(retry.result).location).toBe('/auth/error?reason=state_invalid');
			expect(retry.lichess.calls).toEqual([]);
		}
		expect(db().select().from(session).all()).toHaveLength(0);
	});

	it('shows the player pressing deny as an error state and calls Lichess for nothing', async () => {
		const start = await startLogin();
		const made = makeEvent({
			url: `${ORIGIN}/auth/callback?error=access_denied&state=${start.state}`,
			headers: { cookie: `__Host-oauth=${start.binder}` }
		});
		expect(expectRedirect(await runHandler(callback, made.event)).location).toBe(
			'/auth/error?reason=access_denied'
		);
		expect(made.deleted).toHaveLength(1);
	});

	it('refuses a disabled account with a clear error state and revokes its token', async () => {
		const start = await startLogin();
		const lichess = stubLichess({
			account: json({ id: 'banned', username: 'Banned', disabled: true })
		});
		const finished = await finishLogin(start.state, start.binder, lichess);
		expect(expectRedirect(finished.result).location).toBe('/auth/error?reason=account_refused');
		expect(finished.set).toEqual([]);
		expect(lichess.revoked()).toHaveLength(1);
		expect(db().select().from(session).all()).toEqual([]);
	});

	it('reports a Lichess outage as such', async () => {
		const start = await startLogin();
		const finished = await finishLogin(
			start.state,
			start.binder,
			stubLichess({ token: json({ error: 'invalid_grant' }, 400) })
		);
		expect(expectRedirect(finished.result).location).toBe(
			'/auth/error?reason=lichess_unavailable'
		);
	});

	it('rate limits per client with Retry-After', async () => {
		for (let i = 0; i < 30; i++) await finishLogin('A'.repeat(43), null);
		const limited = await finishLogin('A'.repeat(43), null);
		expect(limited.result.kind).toBe('response');
		if (limited.result.kind !== 'response') return;
		expect(limited.result.response.status).toBe(429);
		expect(limited.result.response.headers.get('retry-after')).toMatch(/^\d+$/);
	});

	it('answers a broken environment with the not-configured error page', async () => {
		vi.stubEnv('LICHESS_CLIENT_ID', '');
		const finished = await finishLogin('A'.repeat(43), null);
		expect(expectRedirect(finished.result).location).toBe('/auth/error?reason=not_configured');
	});
});

describe('POST /auth/logout', () => {
	const post = (token: string | null, extra: Partial<EventInit> = {}) =>
		makeEvent({
			url: `${ORIGIN}/auth/logout`,
			method: 'POST',
			headers: { ...SAME_ORIGIN, ...(token ? { cookie: `__Host-session=${token}` } : {}) },
			form: {},
			...extra
		});

	it('ends this session, clears the cookie and goes home', async () => {
		const token = openSession();
		const other = createSession(db(), {
			userId: 'magnus',
			admin: false,
			userAgent: null,
			now: Date.now()
		});
		const made = post(token, {
			locals: { hasSession: true, session: { id: sha256Hex(token) } as never },
			form: { returnTo: '/standings' }
		});
		expect(expectRedirect(await runHandler(logout, made.event))).toMatchObject({
			status: 303,
			location: '/standings'
		});
		expect(made.deleted).toHaveLength(1);
		expect(made.deleted[0]).toMatchObject({ name: '__Host-session', options: SESSION_OPTIONS });
		const left = db().select().from(session).all();
		expect(left.map((row) => row.id)).toEqual([sha256Hex(other.token)]);
	});

	it('does not follow an unsafe returnTo', async () => {
		const made = post(null, { form: { returnTo: '//evil.com' } });
		expect(expectRedirect(await runHandler(logout, made.event)).location).toBe('/');
	});

	it('is idempotent and sets no cookie for a browser that was not signed in', async () => {
		const made = post(null);
		expect(expectRedirect(await runHandler(logout, made.event)).location).toBe('/');
		expect(made.deleted).toEqual([]);
		expect(made.set).toEqual([]);
	});

	it.each([
		['no Origin', { 'sec-fetch-site': 'same-origin' }],
		['a foreign Origin', { origin: 'https://evil.example' }],
		['cross-site fetch metadata', { origin: ORIGIN, 'sec-fetch-site': 'cross-site' }]
	])('refuses a request with %s and keeps the session', async (_name, headers) => {
		const token = openSession();
		const made = makeEvent({
			url: `${ORIGIN}/auth/logout`,
			method: 'POST',
			headers,
			form: {},
			locals: { hasSession: true, session: { id: sha256Hex(token) } as never }
		});
		const result = await runHandler(logout, made.event);
		expect(result).toMatchObject({ kind: 'error', status: 403 });
		expect(db().select().from(session).all()).toHaveLength(1);
		expect(made.deleted).toEqual([]);
	});
});

describe('POST /auth/logout-all', () => {
	it('revokes every session of the user, other devices included', async () => {
		const token = openSession();
		for (let i = 0; i < 2; i++) {
			createSession(db(), {
				userId: 'magnus',
				admin: false,
				userAgent: null,
				now: Date.now()
			});
		}
		const bystander = openSession('hikaru');
		const made = makeEvent({
			url: `${ORIGIN}/auth/logout-all`,
			method: 'POST',
			headers: { ...SAME_ORIGIN, cookie: `__Host-session=${token}` },
			form: {},
			locals: {
				hasSession: true,
				user: { lichessId: 'magnus' } as never,
				session: { id: sha256Hex(token) } as never
			}
		});
		expectRedirect(await runHandler(logoutAll, made.event));
		expect(
			db()
				.select()
				.from(session)
				.all()
				.map((row) => row.userId)
		).toEqual(['hikaru']);
		expect(made.deleted).toHaveLength(1);
		expect(sha256Hex(bystander)).toBe(db().select().from(session).get()?.id);
	});

	it('answers 401 to an anonymous caller and 403 to a cross-origin one', async () => {
		const anonymous = makeEvent({
			url: `${ORIGIN}/auth/logout-all`,
			method: 'POST',
			headers: SAME_ORIGIN,
			form: {}
		});
		expect(await runHandler(logoutAll, anonymous.event)).toMatchObject({
			kind: 'error',
			status: 401
		});
		const crossOrigin = makeEvent({
			url: `${ORIGIN}/auth/logout-all`,
			method: 'POST',
			headers: { origin: 'https://evil.example' },
			form: {},
			locals: { user: { lichessId: 'magnus' } as never }
		});
		expect(await runHandler(logoutAll, crossOrigin.event)).toMatchObject({
			kind: 'error',
			status: 403
		});
	});
});

describe('GET /api/me', () => {
	async function ask(init: Partial<EventInit> = {}) {
		const made = makeEvent({ url: `${ORIGIN}/api/me`, route: '/api/me', ...init });
		const result = await runHandler(me, made.event);
		if (result.kind !== 'response') throw new Error('expected a response');
		return result.response;
	}

	const signedIn = (lichessId: string, roles: string[], permissions: string[]) => ({
		user: { lichessId, username: lichessId, title: 'GM', roles, permissions } as never,
		session: { id: 'secret-hash', expiresAt: 123, adminVerifiedUntil: null } as never
	});

	it('describes an anonymous caller without any cookie', async () => {
		const response = await ask();
		expect(response.status).toBe(200);
		expect(response.headers.get('cache-control')).toBe('no-store');
		expect(response.headers.has('set-cookie')).toBe(false);
		expect(response.headers.has('access-control-allow-origin')).toBe(false);
		expect(await response.json()).toEqual({
			authenticated: false,
			user: null,
			roles: [],
			permissions: [],
			season: null,
			session: null
		});
	});

	it('returns the player, roles and permissions, never the session id', async () => {
		const response = await ask({ locals: signedIn('magnus', ['player'], ['season:join']) });
		const body = await response.json();
		expect(body).toEqual({
			authenticated: true,
			user: { lichessId: 'magnus', username: 'magnus', title: 'GM' },
			roles: ['player'],
			permissions: ['season:join'],
			season: null,
			session: { expiresAt: 123, adminVerifiedUntil: null }
		});
		expect(JSON.stringify(body)).not.toContain('secret-hash');
		expect(response.headers.get('cache-control')).toBe('no-store');
	});

	it('limits an IP to 240 reads and a user to 60, with Retry-After', async () => {
		vi.useFakeTimers({ toFake: ['Date'] });
		const locals = signedIn('magnus', ['player'], ['season:join']);
		for (let i = 0; i < 60; i++) expect((await ask({ locals })).status).toBe(200);
		const userLimited = await ask({ locals });
		expect(userLimited.status).toBe(429);
		expect(Number(userLimited.headers.get('retry-after'))).toBeGreaterThan(0);

		// anonymous callers share the per-IP bucket: 61 of its 240 tokens are spent
		for (let i = 0; i < 179; i++) expect((await ask()).status).toBe(200);
		expect((await ask()).status).toBe(429);
		expect((await ask({ ip: '198.51.100.9' })).status).toBe(200);
		vi.useRealTimers();
	});

	it('answers 503 when the environment is broken', async () => {
		vi.stubEnv('ORIGIN', 'http://chess.example.org');
		const response = await ask();
		expect(response.status).toBe(503);
		expect(response.headers.get('cache-control')).toBe('no-store');
	});
});
