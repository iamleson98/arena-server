import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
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

// Mail goes to memory (links carry tokens; the test reads them like an inbox).
const outbox = vi.hoisted(() => ({ texts: [] as string[] }));
vi.mock('../../src/lib/server/mail/mailer.ts', () => ({
	mailer: () => ({
		send: (_kind: string, message: { text: string }) => void outbox.texts.push(message.text),
		idle: async () => {}
	}),
	createMailer: () => {
		throw new Error('not in tests');
	}
}));

import { handle, handleError } from '../../src/hooks.server.ts';
import { randomToken, sha256Hex } from '../../src/lib/server/auth/crypto.ts';
import { authLimits, signinBackoff } from '../../src/lib/server/auth/rate-limit.ts';
import { safeErrorMessage, scrubSecrets } from '../../src/lib/server/auth/scrub.ts';
import { closeDb, db } from '../../src/lib/server/db/index.ts';
import { logger } from '../../src/lib/server/http/logger.ts';
import { migrateDb } from '../../src/lib/server/db/migrate.ts';
import { Browser } from './browser.ts';
import { CLIENT_ID, CLIENT_SECRET, GOOGLE_CODE, fakeGoogle, signJwt } from './google.ts';
import { CLIENT_IP, ORIGIN, json, makeEvent, stubAuthEnv } from './harness.ts';

const PLAYER_TOKEN = 'lio_playerTokenThatMustNeverLeak0123456789';
const PASSWORD = 'correct horse battery';
const EMAIL = 'quan.secret@example.org';

let secretsDir: string;
beforeEach(() => {
	captured.lines.length = 0;
	outbox.texts.length = 0;
	secretsDir = mkdtempSync(path.join(tmpdir(), 'arena-redaction-'));
	const secretFile = path.join(secretsDir, 'google');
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
	rmSync(secretsDir, { recursive: true, force: true });
});

const resolveOk = (() => Promise.resolve(new Response('ok'))) as Parameters<
	typeof handle
>[0]['resolve'];

const tokens = (): string[] =>
	outbox.texts.flatMap((text) => [...text.matchAll(/#([A-Za-z0-9_-]{43})/g)].map((m) => m[1]));

/** A Google sign-in through the hook whose token endpoint answers `answer`. */
async function googleAttempt(answer: (nonce: string) => Response, secrets: string[]) {
	let nonce = '';
	const google = fakeGoogle({ token: () => answer(nonce) });
	vi.stubGlobal('fetch', google.fetch);
	const browser = new Browser();
	const started = await browser.request('/auth/google', {
		method: 'POST',
		form: { returnTo: '/standings' }
	});
	const url = new URL(started.response.headers.get('location') ?? '');
	nonce = url.searchParams.get('nonce') ?? '';
	const state = url.searchParams.get('state') ?? '';
	secrets.push(state, nonce, browser.jar.get('__Host-oauth') ?? '');
	await browser.request(
		`/auth/google/callback?code=${encodeURIComponent(GOOGLE_CODE)}&state=${state}`,
		{ ip: CLIENT_IP }
	);
	secrets.push(...browser.jar.values());
}

describe('logs never carry secrets', () => {
	it('stays clean through sign-ups, sign-ins, resets, Google failures and errors', async () => {
		const secrets: string[] = [CLIENT_IP, PASSWORD, EMAIL, CLIENT_SECRET, GOOGLE_CODE];
		const browser = new Browser();
		const post = (target: string, form: Record<string, string>) =>
			browser.request(target, { method: 'POST', form, ip: CLIENT_IP });

		await post('/signup?/request', { email: EMAIL });
		await post('/signup?/finish', {
			token: tokens()[0],
			displayName: 'Quan',
			birthDate: '2000-05-01',
			acceptRules: 'on',
			password: PASSWORD,
			confirm: PASSWORD
		});
		await post('/signin', { email: EMAIL, password: 'a wrong password' });
		await post('/signin', { email: EMAIL, password: PASSWORD });
		await post('/reset?/request', { email: EMAIL });
		await post('/reset?/finish', {
			token: tokens()[1],
			password: 'a brand new passphrase',
			confirm: 'a brand new passphrase'
		});
		secrets.push(...tokens(), ...browser.jar.values(), 'a brand new passphrase');
		expect(tokens()).toHaveLength(2);

		await googleAttempt(() => json({ error: 'invalid_grant' }, 400), secrets);
		await googleAttempt(
			(nonce) => json({ id_token: signJwt({ iss: 'https://evil.example', nonce }) }),
			secrets
		);
		await googleAttempt(() => {
			throw new TypeError(`fetch failed ${PLAYER_TOKEN}`);
		}, secrets);
		secrets.push(PLAYER_TOKEN);

		// a request carrying a session cookie and secrets in its query string and in its path
		const token = randomToken();
		secrets.push(token, sha256Hex(token));
		const withSession = makeEvent({
			url: `${ORIGIN}/join/INVITECODE-9f8e7d6c?code=${GOOGLE_CODE}&state=${'S'.repeat(43)}&access_token=${PLAYER_TOKEN}`,
			headers: { cookie: `__Host-session=${token}` },
			route: '/[[lang=lang]]/join/[code]'
		});
		await handle({ event: withSession.event, resolve: resolveOk });
		secrets.push('INVITECODE-9f8e7d6c');

		// an unexpected error whose message carries secrets
		handleError({
			kind: 'unknown',
			error: new Error(
				`boom ${ORIGIN}/auth/google/callback?code=${GOOGLE_CODE}&state=${'S'.repeat(43)} Bearer ${PLAYER_TOKEN} ${token}`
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
		expect(output).toContain('"route":"/[[lang=lang]]/signin"');
		expect(output).toContain('unhandled error');
		expect(output).toContain('identity provider call failed');
		expect(output).toContain('id token refused');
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

	it('removes the same fields at the top level of a log object', () => {
		logger.warn(
			{
				token: 'TOP-T0K3N',
				ticket: 'v4.public.TOP-TICKET',
				dh: 'TOP-DH',
				deviceId: 'TOP-DEVICE',
				dev_id: 'TOP-DEV-ID',
				kept: 'visible'
			},
			'top level'
		);
		const line = captured.lines.at(-1) ?? '';
		expect(line).toContain('visible');
		expect(line).not.toMatch(/TOP-/);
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
