import fc from 'fast-check';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Every log line the app writes during the flows below is captured and searched. The logger is
// rebuilt with the REAL redact options of `server/http/logger.ts`, writing to memory.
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
import { randomToken, sha256Hex } from '../../src/lib/server/auth/crypto.ts';
import { authLimits } from '../../src/lib/server/auth/rate-limit.ts';
import { safeErrorMessage, scrubSecrets } from '../../src/lib/server/auth/scrub.ts';
import { createSession } from '../../src/lib/server/auth/sessions.ts';
import { closeDb, db } from '../../src/lib/server/db/index.ts';
import { logger } from '../../src/lib/server/http/logger.ts';
import { migrateDb } from '../../src/lib/server/db/migrate.ts';
import { session } from '../../src/lib/server/db/schema.ts';
import { GET as callback } from '../../src/routes/auth/callback/+server.ts';
import { GET as login } from '../../src/routes/auth/login/+server.ts';
import {
	AUTH_CODE,
	CLIENT_IP,
	ORIGIN,
	PLAYER_TOKEN,
	expectRedirect,
	json,
	makeEvent,
	runHandler,
	stubAuthEnv,
	stubLichess
} from './harness.ts';

beforeEach(() => {
	captured.lines.length = 0;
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

const resolveOk = (() => Promise.resolve(new Response('ok'))) as Parameters<
	typeof handle
>[0]['resolve'];

const through = (run: () => Promise<unknown>) =>
	(async () => {
		await run();
		return new Response(null, { status: 303 });
	}) as Parameters<typeof handle>[0]['resolve'];

/** One browser trip through the hook: `/auth/login`, then `/auth/callback` against Lichess. */
async function attempt(script: Parameters<typeof stubLichess>[0], secrets: string[]) {
	const loginEvent = makeEvent({
		url: `${ORIGIN}/auth/login?returnTo=/standings`,
		route: '/auth/login'
	});
	let location = '';
	await handle({
		event: loginEvent.event,
		resolve: through(async () => {
			location = expectRedirect(await runHandler(login, loginEvent.event)).location;
		})
	});
	const binder = loginEvent.set[0].value ?? '';
	const state = new URL(location).searchParams.get('state') ?? '';
	secrets.push(binder, state);

	stubLichess(script);
	const made = makeEvent({
		url: `${ORIGIN}/auth/callback?code=${AUTH_CODE}&state=${state}`,
		headers: { cookie: `__Host-oauth=${binder}` },
		route: '/auth/callback'
	});
	await handle({
		event: made.event,
		resolve: through(async () => {
			await runHandler(callback, made.event);
		})
	});
	if (made.set[0]) secrets.push(made.set[0].value ?? '');
}

describe('logs never carry secrets', () => {
	it('stays clean through sign-ins, failures, errors and a session request', async () => {
		const secrets: string[] = [CLIENT_IP, PLAYER_TOKEN, AUTH_CODE, 'INVITECODE-9f8e7d6c'];
		await attempt({ token: json({ error: 'bad' }, 400) }, secrets);
		await attempt({ account: new TypeError(`fetch failed ${PLAYER_TOKEN}`) }, secrets);
		await attempt({ revoke: json({ error: 'down' }, 503) }, secrets);
		await attempt({}, secrets);
		expect(db().select().from(session).all().length).toBeGreaterThan(0);

		// a request carrying a session cookie and secrets in its query string and in its path
		const stored = db().select().from(session).get();
		const { token } = createSession(db(), {
			userId: stored?.userId ?? 'magnus',
			admin: false,
			userAgent: null,
			now: Date.now() - 600_000
		});
		secrets.push(token, sha256Hex(token));
		const withSession = makeEvent({
			url: `${ORIGIN}/join/INVITECODE-9f8e7d6c?code=${AUTH_CODE}&state=${'S'.repeat(43)}&access_token=${PLAYER_TOKEN}`,
			headers: { cookie: `__Host-session=${token}` },
			route: '/[[lang=lang]]/join/[code]'
		});
		await handle({ event: withSession.event, resolve: resolveOk });

		// an unexpected error whose message carries secrets
		handleError({
			kind: 'unknown',
			error: new Error(
				`boom ${ORIGIN}/auth/callback?code=${AUTH_CODE}&state=${'S'.repeat(43)} Bearer ${PLAYER_TOKEN} ${token}`
			),
			event: makeEvent({
				url: `${ORIGIN}/join/INVITECODE-9f8e7d6c`,
				route: '/[[lang=lang]]/join/[code]'
			}).event,
			issues: undefined
		} as unknown as Parameters<typeof handleError>[0]);

		const output = captured.lines.join('\n');
		expect(output).toContain('"requestId"');
		expect(output).toContain('"route":"/[[lang=lang]]/join/[code]"');
		expect(output).toContain('unhandled error');
		expect(output).toContain('could not revoke the player token');
		expect(output).toContain('lichess sign-in call failed');
		expect(output).toContain('code=[redacted]');
		for (const secret of secrets) {
			expect(secret.length, secret).toBeGreaterThan(10);
			expect(output, secret).not.toContain(secret);
		}
		expect(output).not.toContain('"path"');
		expect(output).not.toMatch(/cookie|authorization/i);
	});

	it('removes the redacted fields with the real redact options', () => {
		logger.info(
			{
				req: {
					token: 'T0K3N',
					cookie: 'C00KIE',
					authorization: 'AUTHZ',
					ip: '10.9.8.7',
					query: 'Q'
				}
			},
			'redaction'
		);
		const output = captured.lines.join('\n');
		expect(output).toContain('redaction');
		for (const secret of ['T0K3N', 'C00KIE', 'AUTHZ', '10.9.8.7']) {
			expect(output).not.toContain(secret);
		}
	});
});

describe('scrubSecrets', () => {
	it.each([
		['redirect ?code=abc123&state=def456 done', 'code=abc123'],
		['code_verifier=Zm9vYmFy', 'Zm9vYmFy'],
		['Authorization: Bearer lio_abcdefghij1234', 'lio_abcdefghij1234'],
		[`token lip_${'k7'.repeat(10)}`, `lip_${'k7'.repeat(10)}`],
		['liu_abcdefghijklmnopqrstuvwxyz012345 was used', 'liu_abcdefghij'],
		[`opaque ${'A'.repeat(43)} value`, 'A'.repeat(43)]
	])('masks %s', (text, secret) => {
		const out = scrubSecrets(text);
		expect(out).not.toContain(secret);
		expect(out).toContain('[redacted]');
	});

	it('keeps ordinary text and never exposes a stack or cause', () => {
		expect(scrubSecrets('SQLITE_BUSY: database is locked')).toBe(
			'SQLITE_BUSY: database is locked'
		);
		const error = new Error('outer', { cause: new Error(`inner ${PLAYER_TOKEN}`) });
		expect(safeErrorMessage(error)).toBe('outer');
		expect(safeErrorMessage('plain failure')).toBe('plain failure');
	});

	it('masks every random 256-bit token wherever it stands between delimiters', () => {
		const delimiter = fc.constantFrom(
			' ',
			'/',
			'?',
			'=',
			'&',
			':',
			',',
			';',
			'"',
			"'",
			'(',
			')',
			'[',
			']',
			'\n',
			'#',
			'.',
			'{',
			'}'
		);
		const word = fc.stringMatching(/^[a-z]{0,12}$/);
		fc.assert(
			fc.property(
				fc.nat(),
				word,
				delimiter,
				delimiter,
				word,
				(_seed, before, d1, d2, after) => {
					const token = randomToken();
					const text = `${before}${d1}${token}${d2}${after}`;
					const out = scrubSecrets(text);
					expect(out).not.toContain(token);
					expect(out.startsWith(before)).toBe(true);
					expect(out.endsWith(after)).toBe(true);
					expect(scrubSecrets(out)).toBe(out);
				}
			),
			{ numRuns: 300 }
		);
	});

	it('leaves strings that merely contain 43 word characters inside longer words alone', () => {
		const long = 'a'.repeat(44);
		expect(scrubSecrets(`x ${long} y`)).toBe(`x ${long} y`);
	});
});
