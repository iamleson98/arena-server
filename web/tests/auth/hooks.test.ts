import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { authLimits } from '../../src/lib/server/auth/rate-limit.ts';
import { createSession } from '../../src/lib/server/auth/sessions.ts';
import { closeDb, db } from '../../src/lib/server/db/index.ts';
import { migrateDb } from '../../src/lib/server/db/migrate.ts';
import { session, user } from '../../src/lib/server/db/schema.ts';
import { handle } from '../../src/hooks.server.ts';
import { ORIGIN, makeEvent, seedUser, stubAuthEnv, type EventInit } from './harness.ts';

const MINUTE = 60_000;

const page = () =>
	new Response('<html></html>', {
		headers: { 'content-type': 'text/html', 'set-cookie': 'tracker=1' }
	});

async function run(init: EventInit, resolveWith: () => Response = page) {
	const made = makeEvent(init);
	const resolve = (() => Promise.resolve(resolveWith())) as Parameters<
		typeof handle
	>[0]['resolve'];
	const response = await handle({ event: made.event, resolve });
	return { response, ...made };
}

const withCookie = (token: string, extra: Record<string, string> = {}) => ({
	cookie: `__Host-session=${token}`,
	...extra
});

function openSession(id = 'magnus', now = Date.now()) {
	seedUser(db(), id);
	return createSession(db(), { userId: id, admin: false, userAgent: null, now }).token;
}

beforeEach(() => {
	stubAuthEnv({ DATABASE_PATH: ':memory:' });
	closeDb();
	migrateDb(db());
});
afterEach(() => {
	closeDb();
	vi.unstubAllEnvs();
	for (const limiter of Object.values(authLimits)) limiter.reset();
});

describe('session resolution', () => {
	it('leaves anonymous requests alone: no lookup, no cookie, still cacheable', async () => {
		// a database path that cannot be opened proves nothing was read
		vi.stubEnv('DATABASE_PATH', '/dev/null/arena.db');
		closeDb();
		const { event, response, set, deleted } = await run({ url: `${ORIGIN}/standings` });
		expect(event.locals).toMatchObject({ hasSession: false, user: null, session: null });
		expect(response.headers.has('set-cookie')).toBe(false);
		expect(response.headers.get('cache-control')).toBe(
			'public, s-maxage=30, stale-while-revalidate=120'
		);
		expect(set).toEqual([]);
		expect(deleted).toEqual([]);
	});

	it('ignores cookies that are not the session cookie', async () => {
		const { event, response } = await run({
			url: `${ORIGIN}/standings`,
			headers: { cookie: 'theme=dark; dev-session=abc; x__Host-session=abc' }
		});
		expect(event.locals.hasSession).toBe(false);
		expect(response.headers.get('cache-control')).toContain('s-maxage=30');
	});

	it('attaches the user and session of a live cookie and makes the page no-store', async () => {
		const token = openSession();
		const { event, response, set, deleted } = await run({
			url: `${ORIGIN}/standings`,
			headers: withCookie(token)
		});
		expect(event.locals.hasSession).toBe(true);
		expect(event.locals.user).toMatchObject({ lichessId: 'magnus', roles: ['player'] });
		expect(event.locals.session).toMatchObject({ userId: 'magnus', adminVerifiedUntil: null });
		expect(response.headers.get('cache-control')).toBe('no-store');
		expect(set).toEqual([]);
		expect(deleted).toEqual([]);
	});

	it('never re-sends the session cookie, whatever the request and however old the session', async () => {
		const token = openSession('magnus', Date.now() - 5 * MINUTE);
		const requests: EventInit[] = [
			{ url: `${ORIGIN}/`, headers: withCookie(token, { 'sec-fetch-mode': 'navigate' }) },
			{ url: `${ORIGIN}/standings`, headers: withCookie(token) },
			{ url: `${ORIGIN}/api/me`, headers: withCookie(token) },
			{
				url: `${ORIGIN}/join`,
				method: 'POST',
				headers: withCookie(token, { origin: ORIGIN, 'sec-fetch-site': 'same-origin' }),
				form: {}
			}
		];
		for (const request of requests) {
			const { set, response } = await run(request);
			expect(set).toEqual([]);
			expect(response.headers.get('set-cookie') ?? '').not.toContain(token);
			expect(response.headers.get('cache-control')).toBe('no-store');
		}
	});

	it.each([
		'/api/time',
		'/api/live/standings',
		'/api/season/status',
		'/healthz',
		'/r/42',
		`/media/sponsors/${'a'.repeat(64)}.png`
	])('skips session resolution entirely on %s, even with a session cookie', async (path) => {
		const token = openSession();
		vi.stubEnv('DATABASE_PATH', '/dev/null/arena.db'); // any lookup would throw
		closeDb();
		const { event, set, deleted } = await run({
			url: `${ORIGIN}${path}`,
			headers: withCookie(token, { 'sec-fetch-mode': 'navigate' })
		});
		expect(event.locals).toMatchObject({ hasSession: false, user: null, session: null });
		expect(set).toEqual([]);
		expect(deleted).toEqual([]);
	});

	it('leaves the immutable cache header of sponsor media alone when a session cookie is sent', async () => {
		const token = openSession();
		vi.stubEnv('DATABASE_PATH', '/dev/null/arena.db'); // any lookup would throw
		closeDb();
		const immutable = 'public, max-age=31536000, immutable';
		const { event, response } = await run(
			{
				url: `${ORIGIN}/media/sponsors/${'b'.repeat(64)}.png`,
				headers: withCookie(token, { 'sec-fetch-mode': 'navigate' })
			},
			() =>
				new Response('png', {
					headers: { 'content-type': 'image/png', 'cache-control': immutable }
				})
		);
		expect(event.locals.hasSession).toBe(false);
		expect(response.headers.get('cache-control')).toBe(immutable);
	});

	it.each(['/api/me', '/auth/logout', '/admin/x', '/standings', '/en/standings', '/join/abc'])(
		'resolves the session on %s',
		async (path) => {
			const token = openSession();
			const { event } = await run({
				url: `${ORIGIN}${path}`,
				method: path === '/auth/logout' ? 'POST' : 'GET',
				headers: withCookie(token, { origin: ORIGIN, 'sec-fetch-site': 'same-origin' }),
				form: path === '/auth/logout' ? {} : undefined
			});
			expect(event.locals.hasSession).toBe(true);
		}
	);

	describe('sliding follows a person, not a poll', () => {
		const lastSeen = () => db().select().from(session).get()?.lastSeenAt ?? 0;
		const stale = () => Date.now() - 10 * MINUTE;

		it('does not move last_seen for a background fetch', async () => {
			const token = openSession('magnus', stale());
			const before = lastSeen();
			for (const mode of ['cors', 'same-origin', 'no-cors', undefined]) {
				await run({
					url: `${ORIGIN}/api/me`,
					headers: withCookie(token, mode ? { 'sec-fetch-mode': mode } : {})
				});
			}
			expect(lastSeen()).toBe(before);
		});

		it('moves last_seen for a navigation and for a state-changing request', async () => {
			const token = openSession('magnus', stale());
			const before = lastSeen();
			await run({
				url: `${ORIGIN}/standings`,
				headers: withCookie(token, { 'sec-fetch-mode': 'navigate' })
			});
			expect(lastSeen()).toBeGreaterThan(before);

			db().update(session).set({ lastSeenAt: before }).run();
			await run({
				url: `${ORIGIN}/join`,
				method: 'POST',
				headers: withCookie(token, { origin: ORIGIN, 'sec-fetch-site': 'same-origin' }),
				form: {}
			});
			expect(lastSeen()).toBeGreaterThan(before);
		});
	});

	describe('admin sessions and polling (fake clock)', () => {
		afterEach(() => vi.useRealTimers());

		it('ends an admin session polled every 30 s for 61 minutes with no navigation', async () => {
			vi.useFakeTimers({ toFake: ['Date'] });
			vi.setSystemTime(1_800_000_000_000);
			seedUser(db(), 'boss');
			const { token } = createSession(db(), {
				userId: 'boss',
				admin: true,
				userAgent: null,
				now: Date.now()
			});
			let last: Awaited<ReturnType<typeof run>> | undefined;
			let firstInvalid = -1;
			for (let second = 30; second <= 61 * 60; second += 30) {
				vi.setSystemTime(1_800_000_000_000 + second * 1000);
				last = await run({
					url: `${ORIGIN}/api/me`,
					headers: withCookie(token, { 'sec-fetch-mode': 'cors' })
				});
				if (firstInvalid < 0 && last.event.locals.user === null) firstInvalid = second;
			}
			expect(firstInvalid).toBe(60 * 60);
			expect(last?.event.locals.user).toBeNull();
			// a background poll never forgets the cookie: only a person's own request does
			expect(last?.deleted).toHaveLength(0);
			expect(db().select().from(session).all()).toHaveLength(0);
			const next = await run({
				url: `${ORIGIN}/admin/season`,
				headers: withCookie(token, { 'sec-fetch-mode': 'navigate' })
			});
			expect(next.deleted).toHaveLength(1);
		});

		it('keeps an admin session alive through /admin requests', async () => {
			vi.useFakeTimers({ toFake: ['Date'] });
			vi.setSystemTime(1_800_000_000_000);
			seedUser(db(), 'boss');
			const { token } = createSession(db(), {
				userId: 'boss',
				admin: true,
				userAgent: null,
				now: Date.now()
			});
			for (let minute = 30; minute <= 7 * 60; minute += 30) {
				vi.setSystemTime(1_800_000_000_000 + minute * MINUTE);
				const { event } = await run({
					url: `${ORIGIN}/admin/season`,
					headers: withCookie(token, { 'sec-fetch-mode': 'navigate' })
				});
				expect(event.locals.user?.lichessId, `minute ${minute}`).toBe('boss');
			}
		});
	});

	it.each([
		['an unknown token', 'A'.repeat(43)],
		['a malformed token', 'not-a-token']
	])('clears the cookie for %s and still refuses caching', async (_name, token) => {
		const { event, response, deleted, set } = await run({
			url: `${ORIGIN}/standings`,
			headers: withCookie(token, { 'sec-fetch-mode': 'navigate' })
		});
		expect(event.locals).toMatchObject({ hasSession: true, user: null, session: null });
		expect(deleted).toHaveLength(1);
		expect(deleted[0]).toMatchObject({ name: '__Host-session' });
		expect(deleted[0].options).toEqual({
			path: '/',
			httpOnly: true,
			secure: true,
			sameSite: 'lax'
		});
		expect(set).toEqual([]);
		expect(response.headers.get('cache-control')).toBe('no-store');
	});

	it('keeps the cookie when a background fetch finds the session gone (the step-up rotates it)', async () => {
		const stale = 'A'.repeat(43);
		for (const [label, init] of [
			[
				'a poll',
				{
					url: `${ORIGIN}/api/me`,
					headers: withCookie(stale, { 'sec-fetch-mode': 'cors' })
				}
			],
			['a plain GET', { url: `${ORIGIN}/standings`, headers: withCookie(stale) }]
		] as const) {
			const { event, deleted, response } = await run(init);
			expect(event.locals, label).toMatchObject({ hasSession: true, user: null });
			expect(deleted, label).toEqual([]);
			expect(response.headers.get('cache-control'), label).toBe('no-store');
		}
		// a navigation or a state-changing request does forget it
		const navigation = await run({
			url: `${ORIGIN}/standings`,
			headers: withCookie(stale, { 'sec-fetch-mode': 'navigate' })
		});
		expect(navigation.deleted).toHaveLength(1);
		const mutation = await run({
			url: `${ORIGIN}/join`,
			method: 'POST',
			headers: withCookie(stale, { origin: ORIGIN, 'sec-fetch-site': 'same-origin' }),
			form: {}
		});
		expect(mutation.deleted).toHaveLength(1);
	});

	it('signs out a disabled user on the next request and revokes all their sessions', async () => {
		const token = openSession();
		const other = createSession(db(), {
			userId: 'magnus',
			admin: false,
			userAgent: null,
			now: Date.now()
		}).token;
		db().update(user).set({ disabled: true }).run();
		const { event, deleted } = await run({
			url: `${ORIGIN}/`,
			headers: withCookie(token, { 'sec-fetch-mode': 'navigate' })
		});
		expect(event.locals.user).toBeNull();
		expect(deleted).toHaveLength(1);
		expect(db().select().from(session).all()).toHaveLength(0);
		const second = await run({ url: `${ORIGIN}/`, headers: withCookie(other) });
		expect(second.event.locals.user).toBeNull();
	});

	it.each<[string, Record<string, string>]>([
		['the database cannot be read', { DATABASE_PATH: '/dev/null/arena.db' }],
		['the environment is misconfigured', { ORIGIN: 'http://chess.example.org' }]
	])('fails closed when %s: anonymous, never cacheable', async (_name, env) => {
		const token = openSession();
		for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
		if ('DATABASE_PATH' in env) closeDb();
		const { event, response } = await run({
			url: `${env.ORIGIN ?? ORIGIN}/standings`,
			headers: withCookie(token)
		});
		expect(event.locals).toMatchObject({ hasSession: true, user: null, session: null });
		expect(response.status).toBe(200);
		expect(response.headers.get('cache-control')).toBe('no-store');
	});
});

describe('Origin and fetch-metadata checks', () => {
	const same = { origin: ORIGIN, 'sec-fetch-site': 'same-origin' };
	const form = { 'content-type': 'application/x-www-form-urlencoded' };

	async function post(path: string, headers: Record<string, string>) {
		let reached = false;
		const result = await run({ url: `${ORIGIN}${path}`, method: 'POST', headers }, () => {
			reached = true;
			return new Response('ok');
		});
		return { status: result.response.status, reached, response: result.response };
	}

	it('lets a same-origin form post through to /auth/logout', async () => {
		expect(await post('/auth/logout', { ...form, ...same })).toMatchObject({
			status: 200,
			reached: true
		});
	});

	it('accepts a same-origin request without fetch metadata (non-browser clients)', async () => {
		expect((await post('/auth/logout', { ...form, origin: ORIGIN })).reached).toBe(true);
	});

	it.each([
		['no Origin', { ...form }],
		['a foreign Origin', { ...form, origin: 'https://evil.example' }],
		[
			'the Origin of a sibling subdomain',
			{ ...form, origin: 'https://evil.chess.example.org' }
		],
		['Sec-Fetch-Site cross-site', { ...form, origin: ORIGIN, 'sec-fetch-site': 'cross-site' }],
		['Sec-Fetch-Site same-site', { ...form, origin: ORIGIN, 'sec-fetch-site': 'same-site' }],
		['Sec-Fetch-Site none', { ...form, origin: ORIGIN, 'sec-fetch-site': 'none' }],
		['a null Origin', { ...form, origin: 'null' }]
	])('refuses a form post to /auth/logout with %s', async (_name, headers) => {
		const result = await post('/auth/logout', headers);
		expect(result).toMatchObject({ status: 403, reached: false });
		expect(result.response.headers.get('cache-control')).toBe('no-store');
	});

	it.each([
		['/auth/logout-all'],
		['/standings'] // a form action on an ordinary page
	])('applies the strict check to form posts on %s too', async (path) => {
		expect((await post(path, { ...form })).status).toBe(403);
		expect(
			(await post(path, { ...form, origin: ORIGIN, 'sec-fetch-site': 'cross-site' })).status
		).toBe(403);
		expect((await post(path, { ...form, ...same })).reached).toBe(true);
	});

	it('keeps the JSON endpoint rule and adds the fetch-metadata check to it', async () => {
		const json = { 'content-type': 'application/json' };
		expect((await post('/api/x', { ...json })).status).toBe(403);
		expect((await post('/api/x', { ...json, origin: 'https://evil.example' })).status).toBe(
			403
		);
		expect(
			(await post('/api/x', { ...json, origin: ORIGIN, 'sec-fetch-site': 'cross-site' }))
				.status
		).toBe(403);
		expect((await post('/api/x', { ...json, ...same })).reached).toBe(true);
	});

	it('does not touch safe methods', async () => {
		const { response } = await run({
			url: `${ORIGIN}/api/me`,
			headers: { 'sec-fetch-site': 'cross-site' }
		});
		expect(response.status).toBe(200);
	});
});

describe('admin gate', () => {
	const same = { origin: ORIGIN, 'sec-fetch-site': 'same-origin' };
	const form = { 'content-type': 'application/x-www-form-urlencoded' };

	function openAdmin(adminVerifiedUntil: number | null = null) {
		seedUser(db(), 'boss');
		const { token } = createSession(db(), {
			userId: 'boss',
			admin: true,
			userAgent: null,
			now: Date.now()
		});
		if (adminVerifiedUntil !== null) db().update(session).set({ adminVerifiedUntil }).run();
		return token;
	}

	// `route` is the route id the router matched; a GET needs an open one (admin-routes.ts)
	async function call(
		path: string,
		method: string,
		headers: Record<string, string>,
		route?: string
	) {
		let reached = false;
		const result = await run(
			{
				url: `${ORIGIN}${path}`,
				method,
				headers,
				route,
				form: method === 'GET' || method === 'HEAD' ? undefined : {}
			},
			() => {
				reached = true;
				return new Response('ok');
			}
		);
		const body = reached ? null : ((await result.response.json()) as { code?: string });
		return { status: result.response.status, reached, code: body?.code };
	}

	it('refuses an anonymous caller (401) and a player (403) on every method', async () => {
		const player = openSession();
		for (const method of ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE']) {
			const headers = method === 'GET' || method === 'HEAD' ? {} : { ...same, ...form };
			expect(await call('/admin/season', method, headers)).toMatchObject({
				status: 401,
				reached: false,
				code: 'unauthenticated'
			});
			expect(
				await call('/admin/season', method, { ...headers, ...withCookie(player) })
			).toMatchObject({
				status: 403,
				reached: false,
				code: 'forbidden'
			});
		}
	});

	it('lets an admin read without a step-up but refuses every mutation without a fresh one', async () => {
		const token = openAdmin();
		const OPEN = '/admin/verify';
		expect((await call('/admin/season', 'GET', withCookie(token), OPEN)).reached).toBe(true);
		expect((await call('/admin/season', 'HEAD', withCookie(token), OPEN)).reached).toBe(true);
		for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
			expect(
				await call('/admin/season/42', method, { ...same, ...form, ...withCookie(token) })
			).toMatchObject({
				status: 403,
				reached: false,
				code: 'step_up_required'
			});
		}
	});

	it('refuses an expired step-up and passes a fresh one', async () => {
		const token = openAdmin(Date.now() - 1);
		const headers = { ...same, ...form, ...withCookie(token) };
		expect((await call('/admin/season', 'POST', headers)).code).toBe('step_up_required');
		db()
			.update(session)
			.set({ adminVerifiedUntil: Date.now() + 60_000 })
			.run();
		expect((await call('/admin/season', 'POST', headers)).reached).toBe(true);
	});

	it('is deny by default for every spelling of an admin path', async () => {
		const token = openAdmin();
		for (const path of [
			'/admin',
			'/admin/',
			'/admin/deep/er/path',
			'/%61dmin/x',
			'/%41DMIN/x',
			'//admin/x',
			'/ADMIN/x',
			'/en/admin/x'
		]) {
			expect(
				await call(path, 'POST', { ...same, ...form, ...withCookie(token) }),
				path
			).toMatchObject({
				status: 403,
				code: 'step_up_required'
			});
			expect((await call(path, 'POST', { ...same, ...form })).status, path).toBe(401);
		}
		// not admin paths
		for (const path of ['/administrator', '/en/rules', '/api/admin']) {
			expect((await call(path, 'POST', { ...same, ...form })).reached, path).toBe(true);
		}
	});
});
