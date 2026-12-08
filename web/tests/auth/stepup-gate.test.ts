import type { RequestEvent } from '@sveltejs/kit';
import { isHttpError, isRedirect } from '@sveltejs/kit';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Every log line written by the flows below is captured with the REAL redact options.
const captured = vi.hoisted(() => ({ lines: [] as string[] }));
vi.mock('../../src/lib/server/http/logger.ts', async () => {
	const { default: pino } = await import('pino');
	const { LOG_REDACT } = await vi.importActual<
		typeof import('../../src/lib/server/http/logger.ts')
	>('../../src/lib/server/http/logger.ts');
	return {
		logger: pino(
			{ level: 'trace', base: { service: 'arena-web' }, redact: LOG_REDACT },
			{ write: (line: string) => void captured.lines.push(line) }
		)
	};
});

import { handle, handleError } from '../../src/hooks.server.ts';
import { adminGate } from '../../src/lib/server/auth/admin-gate.ts';
import { sha256Hex } from '../../src/lib/server/auth/crypto.ts';
import { authLimits } from '../../src/lib/server/auth/rate-limit.ts';
import type { AuthSession, AuthUser } from '../../src/lib/server/auth/roles.ts';
import { requireAdmin } from '../../src/lib/server/auth/roles.ts';
import { requireFreshCode } from '../../src/lib/server/auth/stepup/http.ts';
import { stepUpLimits } from '../../src/lib/server/auth/stepup/limits.ts';
import { MAX_FAILURES, issueEnrolCode } from '../../src/lib/server/auth/stepup/store.ts';
import {
	stepUpLanding,
	stepUpLocation,
	stepUpRedirect
} from '../../src/lib/server/auth/stepup/redirect.ts';
import { base32Decode } from '../../src/lib/server/auth/stepup/base32.ts';
import { hotp, stepAt } from '../../src/lib/server/auth/stepup/totp.ts';
import { closeDb, db } from '../../src/lib/server/db/index.ts';
import { migrateDb } from '../../src/lib/server/db/migrate.ts';
import { adminTotp, session } from '../../src/lib/server/db/schema.ts';
import {
	actions as enrolActions,
	load as enrolLoad
} from '../../src/routes/admin/enrol/+page.server.ts';
import {
	actions as verifyActions,
	load as verifyLoad
} from '../../src/routes/admin/verify/+page.server.ts';
import { CLIENT_IP, ORIGIN, makeEvent, seedUser, stubAuthEnv, type EventInit } from './harness.ts';
import {
	HOUR,
	MINUTE,
	SECRET,
	T0,
	adminSession,
	auditActions,
	auditRows,
	codeAt,
	enrolAdmin
} from './stepup-fixture.ts';

const same = { origin: ORIGIN, 'sec-fetch-site': 'same-origin' };

beforeEach(() => {
	captured.lines.length = 0;
	stubAuthEnv({ DATABASE_PATH: ':memory:' });
	closeDb();
	migrateDb(db());
	vi.useFakeTimers({ toFake: ['Date'] });
	vi.setSystemTime(T0);
});
afterEach(() => {
	vi.useRealTimers();
	closeDb();
	vi.unstubAllEnvs();
	for (const limiter of [...Object.values(authLimits), ...Object.values(stepUpLimits)]) {
		limiter.reset();
	}
});

const user = (permissions: AuthUser['permissions'] = ['admin:access']): AuthUser => ({
	lichessId: 'boss',
	username: 'boss',
	title: null,
	roles: ['player', 'admin'],
	permissions
});
const sessionWith = (adminVerifiedUntil: number | null): AuthSession => ({
	id: 'x',
	userId: 'boss',
	createdAt: T0,
	expiresAt: T0 + 8 * HOUR,
	adminVerifiedUntil
});
const NAVIGATE = { get: (name: string) => (name === 'sec-fetch-mode' ? 'navigate' : null) };
const FETCH = { get: () => null };

describe('adminGate: step-up for mutations and for reading finalist evidence', () => {
	const gate = (
		method: string,
		pathname: string,
		verifiedUntil: number | null,
		headers: { get: (name: string) => string | null } = FETCH,
		search = ''
	) =>
		adminGate(
			{ method, pathname, search, headers },
			{ user: user(), session: sessionWith(verifiedUntil) },
			T0
		);
	const code = async (response: Response | null) =>
		response ? ((await response.json()) as { code: string }).code : null;

	const EVIDENCE = [
		'/admin/seasons/42/finalists',
		'/admin/seasons/42/finalists/7',
		'/admin/seasons/42/finalists-export',
		'/admin/evidence',
		'/admin/evidence/9',
		'/admin/evidence-log',
		'/admin/%65vidence',
		'/admin//evidence',
		'/admin//seasons/42/finalists',
		'/admin/seasons/42%2Ffinalists',
		'/ADMIN/EVIDENCE',
		'/en/admin/evidence',
		'/vi/admin/seasons/42/finalists'
	];

	it.each(EVIDENCE)('requires a step-up to READ %s', async (path) => {
		const fetched = gate('GET', path, null);
		expect(fetched?.status).toBe(403);
		expect(await code(fetched)).toBe('step_up_required');
		expect(gate('HEAD', path, T0 + 1)).toBeNull(); // a fresh step-up unlocks it
		expect(gate('GET', path, T0 + 1)).toBeNull();
		expect(gate('GET', path, T0)?.status).toBe(403); // expired exactly now
		expect(gate('GET', path, T0 - 1)?.status).toBe(403);
	});

	it('sends a navigation to the step-up page and back, a fetch gets the JSON code', () => {
		const response = gate('GET', '/admin/seasons/42/finalists', null, NAVIGATE, '?tab=a&b=c');
		expect(response?.status).toBe(303);
		expect(response?.headers.get('location')).toBe(
			`/admin/verify?returnTo=${encodeURIComponent('/admin/seasons/42/finalists?tab=a&b=c')}`
		);
		const html = gate('GET', '/admin/evidence', null, {
			get: (name) => (name === 'accept' ? 'text/html,application/xhtml+xml' : null)
		});
		expect(html?.status).toBe(303);
		expect(gate('GET', '/admin/evidence', null, FETCH)?.status).toBe(403);
	});

	it.each(['/admin', '/admin/season', '/admin/seasons', '/admin/seasons/42', '/admin/sponsors'])(
		'still reads %s without a step-up',
		(path) => {
			expect(gate('GET', path, null)).toBeNull();
		}
	);

	it('is deny by default for an evidence path it cannot decode', async () => {
		expect(await code(gate('GET', '/admin/seasons/42/%E0%A4%A', null))).toBe(
			'step_up_required'
		);
	});

	it.each(['POST', 'PUT', 'PATCH', 'DELETE'])('requires a step-up for a %s', async (method) => {
		expect(await code(gate(method, '/admin/seasons/42', null))).toBe('step_up_required');
		expect(await code(gate(method, '/admin/seasons/42', T0 - 1))).toBe('step_up_required');
		expect(gate(method, '/admin/seasons/42', T0 + 1)).toBeNull();
	});

	it('lets the two pages that EARN a step-up take a POST without one, exactly and nothing else', async () => {
		expect(gate('POST', '/admin/verify', null)).toBeNull();
		expect(gate('POST', '/admin/enrol', null)).toBeNull();
		for (const [method, path] of [
			['PUT', '/admin/verify'],
			['DELETE', '/admin/enrol'],
			['POST', '/admin/verify/'],
			['POST', '/admin/verify/extra'],
			['POST', '/admin/enrol/extra'],
			['POST', '/admin/verifyx'],
			['POST', '/admin/verify/../season'],
			['POST', '/ADMIN/verify'],
			['POST', '/Admin/Enrol'],
			['POST', '/en/admin/verify'],
			['POST', '/admin/other']
		]) {
			expect(await code(gate(method!, path!, null)), `${method} ${path}`).toBe(
				'step_up_required'
			);
		}
	});

	it('still demands an admin of the exempt pages: anonymous 401, player 403', async () => {
		const anonymous = adminGate(
			{ method: 'POST', pathname: '/admin/verify' },
			{ user: null, session: null },
			T0
		);
		expect(anonymous?.status).toBe(401);
		const player = adminGate(
			{ method: 'POST', pathname: '/admin/verify' },
			{ user: user([]), session: sessionWith(null) },
			T0
		);
		expect(player?.status).toBe(403);
	});
});

describe('requireAdmin with a step-up', () => {
	const guarded = (verifiedUntil: number | null) => ({
		locals: { user: user(), session: sessionWith(verifiedUntil) }
	});

	it('accepts a step-up until adminVerifiedUntil and not a millisecond longer', () => {
		expect(requireAdmin(guarded(T0 + 1), { stepUp: true }, T0).lichessId).toBe('boss');
		for (const verifiedUntil of [null, T0, T0 - 1]) {
			expect(() => requireAdmin(guarded(verifiedUntil), { stepUp: true }, T0)).toThrow(
				expect.objectContaining({
					status: 403,
					body: expect.objectContaining({ code: 'step_up_required' })
				})
			);
		}
		expect(requireAdmin(guarded(null), { stepUp: false }, T0).lichessId).toBe('boss');
	});
});

describe('stepUpRedirect, stepUpFailure and the landing path', () => {
	const url = { pathname: '/admin/seasons/42', search: '?x=1' };

	it('redirects a GET navigation to /admin/verify?returnTo=... and answers anything else with a 403 and its code', () => {
		expect(stepUpLocation(url)).toBe('/admin/verify?returnTo=%2Fadmin%2Fseasons%2F42%3Fx%3D1');
		for (const method of ['GET', 'HEAD']) {
			try {
				stepUpRedirect({ request: { method }, url });
				throw new Error('must throw');
			} catch (thrown) {
				expect(isRedirect(thrown)).toBe(true);
				expect(thrown).toMatchObject({ status: 303, location: stepUpLocation(url) });
			}
		}
		for (const method of ['POST', 'PUT', 'DELETE']) {
			try {
				stepUpRedirect({ request: { method }, url });
				throw new Error('must throw');
			} catch (thrown) {
				expect(isHttpError(thrown)).toBe(true);
				expect(thrown).toMatchObject({ status: 403, body: { code: 'step_up_required' } });
			}
		}
	});

	it('lands only on a same-origin path, never on the step-up pages themselves', () => {
		expect(stepUpLanding('/admin/seasons/42?tab=a')).toBe('/admin/seasons/42?tab=a');
		for (const bad of [
			undefined,
			null,
			'',
			'//evil.example',
			'https://evil.example/x',
			'/\\evil.example',
			'/auth/login',
			'/api/me',
			'/admin/verify',
			'/admin/verify?returnTo=/x',
			'/admin/enrol',
			'/admin/enrol/',
			'/ADMIN/Verify',
			'/admin/%76erify',
			'javascript:alert(1)',
			42
		]) {
			expect(stepUpLanding(bad), String(bad)).toBe('/admin');
		}
	});
});

/** One request through the real hook; the "route" is the callback, run with the session attached. */
async function request(init: EventInit, run: (event: RequestEvent) => unknown) {
	const made = makeEvent(init);
	let result:
		| { kind: 'value'; value: unknown }
		| { kind: 'redirect'; status: number; location: string }
		| {
				kind: 'error';
				status: number;
				body: App.Error;
		  } = { kind: 'value', value: undefined };
	let reached = false;
	const response = await handle({
		event: made.event,
		resolve: (async () => {
			reached = true;
			try {
				result = { kind: 'value', value: await run(made.event) };
			} catch (thrown) {
				if (isRedirect(thrown)) {
					result = { kind: 'redirect', status: thrown.status, location: thrown.location };
				} else if (isHttpError(thrown)) {
					result = { kind: 'error', status: thrown.status, body: thrown.body };
				} else throw thrown;
			}
			return new Response('page');
		}) as Parameters<typeof handle>[0]['resolve']
	});
	return { ...made, response, result, reached };
}

const cookieOf = (token: string) => ({ cookie: `__Host-session=${token}` });
const post = (path: string, token: string, form: Record<string, string>): EventInit => ({
	url: `${ORIGIN}${path}`,
	method: 'POST',
	headers: { ...same, ...cookieOf(token) },
	form,
	route: path.split('?')[0]
});

function setup() {
	enrolAdmin(db());
	return adminSession(db(), 'boss', T0);
}

describe('POST /admin/verify through the hook', () => {
	const verify = (token: string, form: Record<string, string>) =>
		request(post('/admin/verify', token, form), (event) =>
			verifyActions.default(event as never)
		);

	it('turns a valid code into a rotated, stepped-up session and a safe redirect', async () => {
		const { token, id } = setup();
		vi.setSystemTime(T0 + 3 * MINUTE);
		const now = Date.now();
		const done = await verify(token, {
			code: codeAt(now),
			returnTo: '/admin/seasons/42?tab=a'
		});
		expect(done.reached).toBe(true); // the gate let the exempt POST through
		expect(done.result).toEqual({
			kind: 'redirect',
			status: 303,
			location: '/admin/seasons/42?tab=a'
		});

		// the cookie is re-set once, with the NEW token, the same flags and what is left of 8 h
		expect(done.set).toHaveLength(1);
		const [cookie] = done.set;
		expect(cookie!.name).toBe('__Host-session');
		expect(cookie!.value).not.toBe(token);
		expect(cookie!.options).toMatchObject({
			path: '/',
			httpOnly: true,
			secure: true,
			sameSite: 'lax',
			maxAge: (8 * HOUR - 3 * MINUTE) / 1000
		});
		const row = db().select().from(session).get();
		expect(row?.id).toBe(sha256Hex(cookie!.value!));
		expect(row?.id).not.toBe(id);
		expect(row?.adminVerifiedUntil).toBe(now + 5 * MINUTE);

		// the token that was stolen before the step-up gains nothing, not even a read
		const stolen = await request(
			{
				url: `${ORIGIN}/admin/season`,
				headers: { ...cookieOf(token), 'sec-fetch-mode': 'navigate' }
			},
			() => 'never'
		);
		expect(stolen.reached).toBe(false);
		expect(stolen.response.status).toBe(401);
		expect(stolen.deleted).toHaveLength(1);

		// the new token mutates; after 5 minutes it does not
		const mutate = () => request(post('/admin/season', cookie!.value!, {}), () => 'ran');
		expect((await mutate()).reached).toBe(true);
		vi.setSystemTime(now + 5 * MINUTE);
		const late = await mutate();
		expect(late.reached).toBe(false);
		expect(late.response.status).toBe(403);
		expect(await late.response.json()).toMatchObject({ code: 'step_up_required' });
		expect(auditActions(db())).toEqual(['admin.stepup.success']);
	});

	it.each([
		'//evil.example/x',
		'https://evil.example/x',
		'/\\evil.example',
		'/auth/login',
		'/admin/verify',
		'javascript:alert(1)',
		''
	])('never redirects to %j', async (returnTo) => {
		const { token } = setup();
		const done = await verify(token, { code: codeAt(Date.now()), returnTo });
		expect(done.result).toMatchObject({ kind: 'redirect', location: '/admin' });
	});

	it('answers a wrong code with 400 and a code the UI maps, counting the attempt', async () => {
		const { token } = setup();
		const wrong = await verify(token, { code: '000000', returnTo: '/admin' });
		expect(wrong.result).toMatchObject({
			kind: 'value',
			value: { status: 400, data: { code: 'invalid_code' } }
		});
		expect(wrong.set).toEqual([]);
		expect(db().select().from(adminTotp).get()?.failedCount).toBe(1);
		expect(db().select().from(session).get()?.adminVerifiedUntil).toBeNull();
	});

	it('does not touch the database for a malformed code', async () => {
		const { token } = setup();
		for (const code of ['', '12345', 'abcdef', '1234567', '<script>']) {
			const bad = await verify(token, { code, returnTo: '/admin' });
			expect(bad.result).toMatchObject({
				value: { status: 400, data: { code: 'invalid_code' } }
			});
		}
		expect(db().select().from(adminTotp).get()?.failedCount).toBe(0);
		expect(auditActions(db())).toEqual([]);
	});

	it('accepts the code the way authenticators print it (123 456)', async () => {
		const { token } = setup();
		const code = codeAt(Date.now());
		const done = await verify(token, {
			code: `${code.slice(0, 3)} ${code.slice(3)}`,
			returnTo: '/admin'
		});
		expect(done.result.kind).toBe('redirect');
	});

	it('locks after five wrong codes with 429 and Retry-After, and ends the session that tried', async () => {
		const { token } = setup();
		let last;
		for (let i = 0; i < MAX_FAILURES; i += 1) {
			last = await verify(token, { code: '000000', returnTo: '/admin' });
		}
		expect(last!.result).toMatchObject({
			value: {
				status: 429,
				data: { code: 'locked', retryAfterSeconds: 900, permanent: false }
			}
		});
		expect(last!.headersSet['retry-after']).toBe('900');
		// the session and its cookie are gone: the stolen token is dead at once
		expect(db().select().from(session).all()).toEqual([]);
		expect(last!.deleted.map((cookie) => cookie.name)).toEqual(['__Host-session']);
		const dead = await request(
			{
				url: `${ORIGIN}/admin/verify`,
				headers: { cookie: `__Host-session=${token}`, 'sec-fetch-mode': 'navigate' }
			},
			() => 'never'
		);
		expect(dead.response.status).toBe(401);

		// a new sign-in is still locked out: the right code does not help
		const second = adminSession(db(), 'boss', Date.now());
		const locked = await verify(second.token, { code: codeAt(Date.now()), returnTo: '/admin' });
		expect(locked.result).toMatchObject({ value: { status: 429, data: { code: 'locked' } } });
		expect(db().select().from(session).get()?.adminVerifiedUntil).toBeNull();
		expect(auditActions(db())).toContain('admin.stepup.lockout');
		expect(auditActions(db())).toContain('admin.stepup.blocked');
	});

	it('rate limits an account that keeps trying, before the database is asked', async () => {
		const { token } = setup();
		let limited;
		for (let i = 0; i < 21; i += 1) {
			db().update(adminTotp).set({ failedCount: 0, lockedUntil: null }).run();
			limited = await verify(token, { code: '000000', returnTo: '/admin' });
		}
		expect(limited!.result).toMatchObject({
			value: { status: 429, data: { code: 'rate_limited' } }
		});
		expect(Number(limited!.headersSet['retry-after'])).toBeGreaterThan(0);
		// twenty attempts reached the database; the 21st was turned away before it
		expect(auditActions(db())).toHaveLength(20);
	});

	it('rate limits a client address across accounts', async () => {
		const { token } = setup();
		let limited;
		for (let i = 0; i < 41; i += 1) {
			stepUpLimits.verifyUser.reset();
			db().update(adminTotp).set({ failedCount: 0, lockedUntil: null }).run();
			limited = await verify(token, { code: '000000', returnTo: '/admin' });
		}
		expect(limited!.result).toMatchObject({
			value: { status: 429, data: { code: 'rate_limited' } }
		});
	});

	it('refuses a caller whose address cannot be determined in production', async () => {
		const { token } = setup();
		const done = await request(
			{ ...post('/admin/verify', token, { code: '123456' }), ip: null },
			(event) => verifyActions.default(event as never)
		);
		expect(done.result).toMatchObject({
			value: { status: 400, data: { code: 'bad_request' } }
		});
	});

	it('is unavailable, and counts nothing, when ADMIN_SECRET_KEY is missing or wrong', async () => {
		const { token } = setup();
		vi.stubEnv('ADMIN_SECRET_KEY', '');
		const missing = await verify(token, { code: codeAt(Date.now()), returnTo: '/admin' });
		expect(missing.result).toMatchObject({
			value: { status: 503, data: { code: 'unavailable' } }
		});
		vi.stubEnv('ADMIN_SECRET_KEY', Buffer.alloc(32, 9).toString('base64'));
		const wrong = await verify(token, { code: codeAt(Date.now()), returnTo: '/admin' });
		expect(wrong.result).toMatchObject({
			value: { status: 503, data: { code: 'unavailable' } }
		});
		expect(db().select().from(adminTotp).get()?.failedCount).toBe(0);
	});

	it('is refused by the gate for an anonymous caller and a player', async () => {
		setup();
		const anonymous = await request(
			{
				url: `${ORIGIN}/admin/verify`,
				method: 'POST',
				headers: same,
				form: { code: '123456' }
			},
			() => 'never'
		);
		expect(anonymous.reached).toBe(false);
		expect(anonymous.response.status).toBe(401);
		seedUser(db(), 'magnus');
		const { createSession } = await import('../../src/lib/server/auth/sessions.ts');
		const { token } = createSession(db(), {
			userId: 'magnus',
			admin: false,
			userAgent: null,
			now: T0
		});
		const player = await request(
			post('/admin/verify', token, { code: '123456' }),
			() => 'never'
		);
		expect(player.reached).toBe(false);
		expect(player.response.status).toBe(403);
	});

	it('refuses a cross-origin post before anything else', async () => {
		const { token } = setup();
		const evil = await request(
			{
				...post('/admin/verify', token, { code: codeAt(Date.now()) }),
				headers: {
					origin: 'https://evil.example',
					'sec-fetch-site': 'cross-site',
					...cookieOf(token)
				}
			},
			() => 'never'
		);
		expect(evil.reached).toBe(false);
		expect(evil.response.status).toBe(403);
	});

	it('shows the page to an enrolled admin and sends an unenrolled one to enrol', async () => {
		const { token } = setup();
		const page = await request(
			{
				url: `${ORIGIN}/admin/verify?returnTo=/admin/seasons/1&lang=en`,
				headers: cookieOf(token),
				route: '/admin/verify'
			},
			(event) => verifyLoad(event as never)
		);
		expect(page.result).toMatchObject({
			value: { lang: 'en', returnTo: '/admin/seasons/1' }
		});
		db().delete(adminTotp).run();
		const unenrolled = await request(
			{
				url: `${ORIGIN}/admin/verify?returnTo=/admin/seasons/1`,
				headers: cookieOf(token),
				route: '/admin/verify'
			},
			(event) => verifyLoad(event as never)
		);
		expect(unenrolled.result).toEqual({
			kind: 'redirect',
			status: 303,
			location: '/admin/enrol?returnTo=%2Fadmin%2Fseasons%2F1'
		});
	});
});

describe('/admin/enrol through the hook', () => {
	const enrolRequest = (
		token: string,
		action: 'begin' | 'complete',
		form: Record<string, string>
	) =>
		request(post(`/admin/enrol?/${action}`, token, form), (event) =>
			enrolActions[action](event as never)
		);

	it('needs the CLI code: a stolen session alone cannot enrol', async () => {
		seedUser(db(), 'boss');
		const { token } = adminSession(db(), 'boss', T0);
		for (const code of ['', 'A'.repeat(32), 'ABCD-EFGH', 'not a code']) {
			const refused = await enrolRequest(token, 'begin', { code });
			expect(refused.result).toMatchObject({
				value: { status: 400, data: { code: 'invalid_code' } }
			});
		}
		expect(db().select().from(adminTotp).all()).toEqual([]);
		// a session of someone else does not use the code either
		seedUser(db(), 'admin1');
		const { code } = issueEnrolCode(db(), { lichessId: 'admin1', actor: 'cli:ops', now: T0 });
		const wrongUser = await enrolRequest(token, 'begin', { code });
		expect(wrongUser.result).toMatchObject({
			value: { status: 400, data: { code: 'invalid_code' } }
		});
	});

	it('enrols end to end: code, secret shown once, first code, TOTP stored, session stepped up', async () => {
		seedUser(db(), 'boss');
		const { token } = adminSession(db(), 'boss', T0);
		const { code } = issueEnrolCode(db(), { lichessId: 'boss', actor: 'cli:ops', now: T0 });

		const begun = await enrolRequest(token, 'begin', { code: code.toLowerCase() });
		const { started } = (
			begun.result as {
				value: { started: { secretBase32: string; otpauthUri: string; pending: string } };
			}
		).value;
		expect(started.otpauthUri).toContain('otpauth://totp/Chess%20Arena:boss');
		expect(db().select().from(adminTotp).all()).toEqual([]);
		const secret = base32Decode(started.secretBase32)!;

		// a wrong first code keeps the secret on screen and stores nothing
		const wrong = await enrolRequest(token, 'complete', {
			code: '000000',
			pending: started.pending,
			returnTo: '/admin/seasons/1'
		});
		expect(wrong.result).toMatchObject({
			value: {
				status: 400,
				data: { code: 'invalid_code', started: { secretBase32: started.secretBase32 } }
			}
		});
		const malformed = await enrolRequest(token, 'complete', {
			code: 'x',
			pending: started.pending,
			returnTo: '/admin'
		});
		expect(malformed.result).toMatchObject({
			value: { data: { started: { secretBase32: started.secretBase32 } } }
		});
		expect(db().select().from(adminTotp).all()).toEqual([]);

		vi.setSystemTime(T0 + MINUTE);
		const done = await enrolRequest(token, 'complete', {
			code: hotp(secret, stepAt(Date.now())),
			pending: started.pending,
			returnTo: '/admin/seasons/1'
		});
		expect(done.result).toEqual({
			kind: 'redirect',
			status: 303,
			location: '/admin/seasons/1'
		});
		expect(done.set[0]!.value).not.toBe(token);
		expect(db().select().from(adminTotp).get()).toMatchObject({ userId: 'boss' });
		expect(db().select().from(session).get()?.adminVerifiedUntil).toBe(T0 + 6 * MINUTE);

		// the page now says "already enrolled", and a new CLI code cannot overwrite the TOTP
		const page = await request(
			{
				url: `${ORIGIN}/admin/enrol`,
				headers: cookieOf(done.set[0]!.value!),
				route: '/admin/enrol'
			},
			(event) => enrolLoad(event as never)
		);
		expect(page.result).toMatchObject({ value: { enrolled: true } });
		const again = issueEnrolCode(db(), {
			lichessId: 'boss',
			actor: 'cli:ops',
			now: T0 + MINUTE
		});
		const refused = await enrolRequest(done.set[0]!.value!, 'begin', { code: again.code });
		expect(refused.result).toMatchObject({
			value: { status: 409, data: { code: 'already_enrolled' } }
		});
		expect(auditActions(db())).toEqual([
			'admin.enrol.code_issued',
			'admin.enrol.begin',
			'admin.enrol.failure',
			'admin.enrol.failure',
			'admin.enrol.complete',
			'admin.enrol.code_issued',
			'admin.enrol.refused'
		]);
		expect(auditRows(db()).at(-1)?.payload).toMatchObject({ reason: 'already_enrolled' });
	});
});

describe('logs and audit never carry secrets', () => {
	it('keeps codes, secrets, tokens and cookies out of every log line and audit row', async () => {
		seedUser(db(), 'boss');
		const { token } = adminSession(db(), 'boss', T0);
		const { code } = issueEnrolCode(db(), { lichessId: 'boss', actor: 'cli:ops', now: T0 });
		const begun = await request(post('/admin/enrol?/begin', token, { code }), (event) =>
			enrolActions.begin(event as never)
		);
		const { started } = (
			begun.result as { value: { started: { secretBase32: string; pending: string } } }
		).value;
		const secret = base32Decode(started.secretBase32)!;
		const done = await request(
			post('/admin/enrol?/complete', token, {
				code: hotp(secret, stepAt(Date.now())),
				pending: started.pending,
				returnTo: '/admin'
			}),
			(event) => enrolActions.complete(event as never)
		);
		const live = done.set[0]!.value!;
		vi.setSystemTime(T0 + 2 * MINUTE);
		const typed = codeAt(Date.now(), secret);
		for (const wrong of ['111111', '222222']) {
			await request(
				post('/admin/verify', live, { code: wrong, returnTo: '/admin' }),
				(event) => verifyActions.default(event as never)
			);
		}
		await request(post('/admin/verify', live, { code: typed, returnTo: '/admin' }), (event) =>
			verifyActions.default(event as never)
		);
		// a broken environment is logged as a message, not as a value
		vi.stubEnv('ADMIN_SECRET_KEY', 'not-a-key-but-looks-secret');
		await request(post('/admin/verify', live, { code: typed, returnTo: '/admin' }), (event) =>
			verifyActions.default(event as never)
		);

		const logs = captured.lines.join('\n');
		expect(logs).toContain('"requestId"');
		const audit = JSON.stringify(
			auditRows(db()).map(({ actor, action, target, payload }) => [
				actor,
				action,
				target,
				payload
			])
		);
		for (const hidden of [
			code,
			code.toLowerCase(),
			started.secretBase32,
			started.pending,
			secret.toString('hex'),
			SECRET.toString(),
			token,
			live,
			sha256Hex(token),
			sha256Hex(live),
			CLIENT_IP,
			'not-a-key-but-looks-secret',
			'111111',
			'222222'
		]) {
			expect(logs, hidden).not.toContain(hidden);
			expect(audit, hidden).not.toContain(hidden);
		}
		expect(logs).not.toMatch(/cookie|authorization/i);
	});
});

describe("adminGate classifies by the router's route id", () => {
	const gate = (
		method: string,
		pathname: string,
		routeId: string | null,
		verifiedUntil: number | null = null,
		headers: { get: (name: string) => string | null } = FETCH
	) =>
		adminGate(
			{ method, pathname, headers, routeId },
			{ user: user(), session: sessionWith(verifiedUntil) },
			T0
		);

	it('reads an open route without a step-up and an evidence route only with one', () => {
		expect(gate('GET', '/admin/verify', '/admin/verify')).toBeNull();
		expect(gate('GET', '/admin/enrol', '/admin/enrol')).toBeNull();
		// a route nobody has classified yet is evidence: deny by default
		expect(gate('GET', '/admin/unclassified/7', '/admin/unclassified/[id]')?.status).toBe(403);
		expect(gate('GET', '/admin/unclassified/7', '/admin/unclassified/[id]', T0 + 1)).toBeNull();
	});

	it('treats an /admin path that matched no route as evidence', () => {
		for (const path of ['/admin/nothing-here', '/admin/%65vidence', '/ADMIN/x', '//admin/y']) {
			expect(gate('GET', path, null)?.status, path).toBe(403);
		}
		const navigation = gate('GET', '/admin/nothing-here', null, null, NAVIGATE);
		expect(navigation?.status).toBe(303);
	});

	it('is not fooled by route ids that are Object.prototype keys', () => {
		for (const id of ['__proto__', 'constructor', 'toString', 'hasOwnProperty']) {
			expect(gate('GET', '/admin/x', id)?.status, id).toBe(403);
		}
	});

	it('exempts the POST of exactly the two step-up routes, by route id', () => {
		expect(gate('POST', '/admin/verify', '/admin/verify')).toBeNull();
		expect(gate('POST', '/admin/enrol', '/admin/enrol')).toBeNull();
		for (const [method, path, id] of [
			['POST', '/admin/verify', null], // no route matched
			['POST', '/admin/verify', '/x'],
			['POST', '/admin/verify/extra', '/admin/verify/[x]'],
			['POST', '/admin/other', '/admin/other'],
			['POST', '/ADMIN/%76erify', null],
			['PUT', '/admin/verify', '/admin/verify'],
			['DELETE', '/admin/enrol', '/admin/enrol']
		] as const) {
			expect(gate(method, path, id)?.status, `${method} ${path} ${id}`).toBe(403);
		}
	});

	it('gates a route id under /admin even when the path does not look like it', () => {
		expect(gate('GET', '/anything', '/[[lang=lang]]/admin/secret')?.status).toBe(403);
		expect(gate('POST', '/anything', '/admin/x')?.status).toBe(403);
	});
});

describe("hook refusals speak SvelteKit's action protocol to an enhanced form", () => {
	const ACTION = { 'x-sveltekit-action': 'true' };
	// what `deserialize` does with a response that carries no `data`: JSON.parse and read `type`
	const deserialized = async (response: Response) =>
		JSON.parse(await response.text()) as {
			type?: string;
			error?: { message?: string; code?: string };
			code?: string;
		};

	it('answers step_up_required, 401 and 403 with {type:"error"} and the real status', async () => {
		const { token } = setup();
		const mutate = (headers: Record<string, string>, extra: Partial<EventInit> = {}) =>
			request(
				{
					url: `${ORIGIN}/admin/season`,
					method: 'POST',
					headers: { ...same, ...headers },
					form: {},
					route: '/admin/season',
					...extra
				},
				() => 'never'
			);

		const noStepUp = await mutate({ ...ACTION, ...cookieOf(token) });
		expect(noStepUp.reached).toBe(false);
		expect(noStepUp.response.status).toBe(403);
		expect(await deserialized(noStepUp.response)).toEqual({
			type: 'error',
			error: { message: 'Step-up verification required', code: 'step_up_required' }
		});

		const anonymous = await mutate(ACTION);
		expect(anonymous.response.status).toBe(401);
		expect(await deserialized(anonymous.response)).toMatchObject({
			type: 'error',
			error: { code: 'unauthenticated' }
		});

		seedUser(db(), 'magnus');
		const { createSession } = await import('../../src/lib/server/auth/sessions.ts');
		const player = createSession(db(), {
			userId: 'magnus',
			admin: false,
			userAgent: null,
			now: T0
		});
		const notAdmin = await mutate({ ...ACTION, ...cookieOf(player.token) });
		expect(notAdmin.response.status).toBe(403);
		expect(await deserialized(notAdmin.response)).toMatchObject({
			type: 'error',
			error: { code: 'forbidden' }
		});

		const crossOrigin = await mutate({
			...ACTION,
			...cookieOf(token),
			origin: 'https://evil.example',
			'sec-fetch-site': 'cross-site'
		});
		expect(crossOrigin.response.status).toBe(403);
		expect(await deserialized(crossOrigin.response)).toMatchObject({
			type: 'error',
			error: { code: 'forbidden' }
		});
	});

	it('keeps the plain JSON body, with the same code, for every other caller', async () => {
		const { token } = setup();
		const plain = await request(
			{
				url: `${ORIGIN}/admin/season`,
				method: 'POST',
				headers: { ...same, ...cookieOf(token) },
				form: {},
				route: '/admin/season'
			},
			() => 'never'
		);
		expect(plain.response.status).toBe(403);
		expect(await deserialized(plain.response)).toEqual({
			error: 'step_up_required',
			code: 'step_up_required',
			message: 'Step-up verification required'
		});
	});

	it('a refused data request carries the code SvelteKit shows as page.error', async () => {
		const { token } = setup();
		const read = await request(
			{
				url: `${ORIGIN}/admin/seasons/7/finalists`,
				headers: cookieOf(token),
				route: '/admin/seasons/[id]/finalists'
			},
			() => 'never'
		);
		expect(read.response.status).toBe(403);
		expect(await deserialized(read.response)).toMatchObject({ code: 'step_up_required' });
	});
});

describe('requireFreshCode: an authenticator code for an irreversible action', () => {
	const ROUTE = '/admin/seasons/[id]/finalise';
	const steppedUp = () => {
		const made = setup();
		db()
			.update(session)
			.set({ adminVerifiedUntil: T0 + 5 * MINUTE })
			.run();
		return made;
	};
	const act = (
		token: string,
		form: Record<string, string>,
		headers: Record<string, string> = {}
	) =>
		request(
			{
				...post('/admin/seasons/9/finalise', token, form),
				route: ROUTE,
				headers: { ...same, ...cookieOf(token), ...headers }
			},
			async (event) => {
				requireFreshCode(event as never, await event.request.formData());
				return 'done';
			}
		);

	it('lets the action run on a current code, spends the step and audits the purpose', async () => {
		const { token } = steppedUp();
		const done = await act(token, { stepUpCode: codeAt(Date.now()) });
		expect(done.result).toEqual({ kind: 'value', value: 'done' });
		expect(auditRows(db()).at(-1)).toMatchObject({
			action: 'admin.code.success',
			payload: { purpose: ROUTE }
		});
		expect(db().select().from(session).get()?.id).toBe(sha256Hex(token)); // not rotated
		// the same code authorises nothing a second time
		const again = await act(token, { stepUpCode: codeAt(Date.now()) });
		expect(again.result).toMatchObject({
			kind: 'error',
			status: 400,
			body: { code: 'invalid_code' }
		});
	});

	it('accepts the code as printed (123 456)', async () => {
		const { token } = steppedUp();
		const code = codeAt(Date.now());
		const done = await act(token, { stepUpCode: `${code.slice(0, 3)} ${code.slice(3)}` });
		expect(done.result).toEqual({ kind: 'value', value: 'done' });
	});

	it.each([[{}], [{ stepUpCode: '' }], [{ stepUpCode: '12345' }], [{ stepUpCode: 'abcdef' }]])(
		'throws code_required for %j without touching the counters',
		async (form) => {
			const { token } = steppedUp();
			const refused = await act(token, form);
			expect(refused.result).toMatchObject({
				kind: 'error',
				status: 400,
				body: { code: 'code_required' }
			});
			expect(db().select().from(adminTotp).get()?.failedCount).toBe(0);
			expect(auditActions(db())).toEqual([]);
		}
	);

	it('throws invalid_code for a wrong code and counts it', async () => {
		const { token } = steppedUp();
		const refused = await act(token, { stepUpCode: '000000' });
		expect(refused.result).toMatchObject({
			kind: 'error',
			status: 400,
			body: { code: 'invalid_code' }
		});
		expect(db().select().from(adminTotp).get()?.failedCount).toBe(1);
		expect(auditActions(db())).toEqual(['admin.stepup.failure']);
	});

	it('locks the account after 5 wrong codes, ends the session and forgets its cookie', async () => {
		const { token } = steppedUp();
		let last;
		for (let i = 0; i < MAX_FAILURES; i += 1) last = await act(token, { stepUpCode: '000000' });
		expect(last!.result).toMatchObject({
			kind: 'error',
			status: 429,
			body: { code: 'locked', retryAfterSeconds: 900 }
		});
		expect(db().select().from(session).all()).toEqual([]);
		expect(last!.deleted.map((cookie) => cookie.name)).toEqual(['__Host-session']);
	});

	it('is rate limited before the database is asked', async () => {
		const { token } = steppedUp();
		let last;
		for (let i = 0; i < 21; i += 1) {
			db().update(adminTotp).set({ failedCount: 0, lockedUntil: null }).run();
			last = await act(token, { stepUpCode: '000000' });
		}
		expect(last!.result).toMatchObject({
			kind: 'error',
			status: 429,
			body: { code: 'rate_limited' }
		});
	});

	it('still needs the step-up itself and an admin: it never stands in for requireAdmin', async () => {
		seedUser(db(), 'boss');
		const made = makeEvent({
			url: `${ORIGIN}/admin/seasons/9/finalise`,
			method: 'POST',
			route: ROUTE,
			locals: { user: user(), session: sessionWith(null) }
		});
		const form = new FormData();
		form.set('stepUpCode', '123456');
		expect(() => requireFreshCode(made.event, form)).toThrow(
			expect.objectContaining({
				status: 403,
				body: expect.objectContaining({ code: 'step_up_required' })
			})
		);
		const player = makeEvent({
			url: `${ORIGIN}/admin/seasons/9/finalise`,
			method: 'POST',
			route: ROUTE,
			locals: { user: user([]), session: sessionWith(T0 + 5 * MINUTE) }
		});
		expect(() => requireFreshCode(player.event, form)).toThrow(
			expect.objectContaining({
				status: 403,
				body: expect.objectContaining({ code: 'forbidden' })
			})
		);
	});
});

describe('what handleError logs for database errors', () => {
	const logged = () => captured.lines.join('\n');
	const report = (error: unknown) =>
		handleError({
			kind: 'unknown',
			error,
			event: makeEvent({ url: `${ORIGIN}/admin/x`, route: '/admin/x' }).event,
			issues: undefined
		} as unknown as Parameters<typeof handleError>[0]);

	it('cuts the bound parameters of a failed query (drizzle: "\\nparams:") out of the log', () => {
		const { id } = (seedUser(db(), 'boss'), adminSession(db(), 'boss', T0));
		// the shape drizzle's DrizzleQueryError has: the SQL, then the bound values on their own line
		const failed = Object.assign(
			new Error(
				`Failed query: insert into "session" ("id", "user_id") values (?, ?)\nparams: ${id},boss,${codeAt(T0)}`
			),
			{ name: 'DrizzleQueryError', cause: new Error('UNIQUE constraint failed: session.id') }
		);
		report(failed);
		expect(logged()).toContain('Failed query: insert into');
		expect(logged()).not.toContain('params:');
		expect(logged()).not.toContain(id);
		expect(logged()).not.toContain(`boss,${codeAt(T0)}`);
		expect(logged()).not.toContain('UNIQUE constraint');
	});

	it('also masks a 64-hex hash that is not behind "params:"', () => {
		const hash = sha256Hex('a-session-token');
		report(new Error(`session ${hash} is corrupt (${hash.toUpperCase()})`));
		expect(logged()).not.toContain(hash);
		expect(logged()).not.toContain(hash.toUpperCase());
		expect(logged()).toContain('[redacted]');
	});

	it('logs an unexpected driver error by message only', () => {
		let caught: unknown;
		try {
			db().$client.prepare('select * from no_such_table where id = ?').get('S3CRET-VALUE');
		} catch (error) {
			caught = error;
		}
		report(caught);
		expect(logged()).toContain('no such table: no_such_table');
		expect(logged()).not.toContain('S3CRET-VALUE');
		expect(logged()).not.toMatch(/"stack"|at \w+ \(/);
	});
});
