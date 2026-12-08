import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
	AuthConfigError,
	GOOGLE_PROVIDER,
	adminIds,
	allowedOrigin,
	deployment,
	googleClient,
	googleEnabled,
	maxPendingStates,
	parseUserId
} from '../../src/lib/server/auth/config.ts';
import { cookieOptions, readCookie } from '../../src/lib/server/auth/cookies.ts';

const PROD = { ORIGIN: 'https://chess.example.org', NODE_ENV: 'production' };
const DEV = {
	ORIGIN: 'http://localhost:3003',
	AUTH_INSECURE_DEV_COOKIES: 'true',
	NODE_ENV: 'development'
};

describe('deployment', () => {
	it('uses __Host- cookies over https', () => {
		const config = deployment(PROD);
		expect(config).toEqual({
			origin: 'https://chess.example.org',
			secureCookies: true,
			cookieNames: {
				session: '__Host-session',
				oauth: '__Host-oauth',
				signup: '__Host-signup',
				knownDevice: '__Host-known-device'
			}
		});
		expect(cookieOptions(config, 600)).toEqual({
			path: '/',
			httpOnly: true,
			secure: true,
			sameSite: 'lax',
			maxAge: 600
		});
	});

	it('normalises the origin', () => {
		expect(deployment({ ...PROD, ORIGIN: 'https://chess.example.org/' }).origin).toBe(
			'https://chess.example.org'
		);
	});

	it.each([
		['a missing ORIGIN', { ORIGIN: undefined }],
		['a relative ORIGIN', { ORIGIN: '/chess' }],
		['a plain-http ORIGIN without the dev flag', { ORIGIN: 'http://localhost:3003' }],
		['a plain-http public ORIGIN', { ORIGIN: 'http://chess.example.org' }]
	])('refuses %s', (_name, override) => {
		expect(() => deployment({ ...PROD, ...override })).toThrow(AuthConfigError);
	});

	it('offers separate non-Secure dev cookies only on http loopback outside production', () => {
		const config = deployment(DEV);
		expect(config.secureCookies).toBe(false);
		expect(config.cookieNames).toEqual({
			session: 'dev-session',
			oauth: 'dev-oauth',
			signup: 'dev-signup',
			knownDevice: 'dev-known-device'
		});
		expect(cookieOptions(config)).toMatchObject({
			secure: false,
			httpOnly: true,
			sameSite: 'lax'
		});
		expect(
			deployment({ ...DEV, NODE_ENV: 'test', ORIGIN: 'http://127.0.0.1:4173' }).secureCookies
		).toBe(false);
	});

	it.each([
		['in production', { NODE_ENV: 'production' }],
		['with an https ORIGIN', { ORIGIN: 'https://chess.example.org' }],
		['with a public http ORIGIN', { ORIGIN: 'http://chess.example.org' }],
		['with a lookalike host', { ORIGIN: 'http://localhost.evil.example' }]
	])('refuses the dev cookie mode %s', (_name, override) => {
		expect(() => deployment({ ...DEV, ...override })).toThrow(AuthConfigError);
	});
});

const secrets = mkdtempSync(path.join(tmpdir(), 'arena-google-'));
const SECRET_FILE = path.join(secrets, 'client-secret');
writeFileSync(SECRET_FILE, 'google-client-secret\n');
afterAll(() => rmSync(secrets, { recursive: true, force: true }));

const GOOGLE = {
	...PROD,
	GOOGLE_CLIENT_ID: '1234-abc.apps.googleusercontent.com',
	GOOGLE_CLIENT_SECRET_FILE: SECRET_FILE,
	GOOGLE_REDIRECT_URL: 'https://chess.example.org/auth/google/callback'
};

describe('googleClient', () => {
	it('is off without a client id, and the button is hidden', () => {
		expect(googleClient(PROD)).toBeNull();
		expect(googleEnabled(PROD)).toBe(false);
		expect(googleEnabled({ ...PROD, GOOGLE_CLIENT_ID: '  ' })).toBe(false);
	});

	it("reads the secret from its file and pins Google's endpoints", () => {
		expect(googleEnabled(GOOGLE)).toBe(true);
		expect(googleClient(GOOGLE)).toEqual({
			...GOOGLE_PROVIDER,
			clientId: '1234-abc.apps.googleusercontent.com',
			clientSecret: 'google-client-secret',
			redirectUri: 'https://chess.example.org/auth/google/callback'
		});
	});

	it.each([
		['a malformed client id', { GOOGLE_CLIENT_ID: 'id with spaces' }],
		[
			'a redirect on another origin',
			{ GOOGLE_REDIRECT_URL: 'https://evil.example/auth/google/callback' }
		],
		[
			'a redirect to another path',
			{ GOOGLE_REDIRECT_URL: 'https://chess.example.org/auth/callback' }
		],
		[
			'a redirect with a query',
			{ GOOGLE_REDIRECT_URL: 'https://chess.example.org/auth/google/callback?x=1' }
		],
		['a relative redirect', { GOOGLE_REDIRECT_URL: '/auth/google/callback' }],
		['no secret file', { GOOGLE_CLIENT_SECRET_FILE: '' }],
		['a missing secret file', { GOOGLE_CLIENT_SECRET_FILE: path.join(secrets, 'nope') }]
	])('refuses %s without echoing a value', (_name, override) => {
		let message = '';
		try {
			googleClient({ ...GOOGLE, ...override });
		} catch (error) {
			expect(error).toBeInstanceOf(AuthConfigError);
			message = (error as Error).message;
		}
		expect(message).toMatch(/GOOGLE_/);
		expect(message).not.toContain('google-client-secret');
		expect(message).not.toContain('evil.example');
	});
});

describe('adminIds', () => {
	it('parses a comma list of user ids', () => {
		expect(adminIds({ ADMIN_USER_IDS: '1, 900 ,,' })).toEqual(new Set([1, 900]));
		expect(adminIds({})).toEqual(new Set());
	});

	it.each(['x', '0', '-1', '1.5', '01', '9007199254740992', '1 2', 'boss'])(
		'fails on the invalid entry %j instead of skipping it',
		(entry) => {
			expect(() => adminIds({ ADMIN_USER_IDS: `1,${entry}` })).toThrow(AuthConfigError);
		}
	);

	it('parses user ids in the arena range only', () => {
		expect(parseUserId('1')).toBe(1);
		expect(parseUserId('9007199254740991')).toBe(9_007_199_254_740_991);
		for (const bad of ['', '0', '-3', '+3', '3e2', ' 3', '9007199254740992']) {
			expect(parseUserId(bad), bad).toBeNull();
		}
	});
});

describe('allowedOrigin', () => {
	it('is the normalised ORIGIN, never the raw string', () => {
		expect(allowedOrigin({ ORIGIN: 'https://chess.example.org/' }, 'http://other')).toBe(
			'https://chess.example.org'
		);
		expect(
			allowedOrigin({ ORIGIN: 'https://chess.example.org/admin?x=1' }, 'http://other')
		).toBe('https://chess.example.org');
		expect(allowedOrigin({ ORIGIN: 'HTTPS://Chess.Example.org:443' }, 'http://other')).toBe(
			'https://chess.example.org'
		);
	});

	it('falls back to the request origin only when ORIGIN is unset or unparseable', () => {
		expect(allowedOrigin({}, 'http://localhost:5173')).toBe('http://localhost:5173');
		expect(allowedOrigin({ ORIGIN: 'not a url' }, 'http://localhost:5173')).toBe(
			'http://localhost:5173'
		);
	});
});

describe('pending sign-in limit', () => {
	it('defaults to 20000 and takes AUTH_MAX_PENDING_STATES', () => {
		expect(maxPendingStates(PROD)).toBe(20_000);
		expect(maxPendingStates({ ...PROD, AUTH_MAX_PENDING_STATES: '500' })).toBe(500);
		for (const bad of ['0', '-1', 'many', '1.5']) {
			expect(() => maxPendingStates({ ...PROD, AUTH_MAX_PENDING_STATES: bad })).toThrow(
				AuthConfigError
			);
		}
	});
});

describe('readCookie', () => {
	it('finds a cookie by exact name', () => {
		expect(readCookie('a=1; __Host-session=tok; b=2', '__Host-session')).toBe('tok');
		expect(readCookie('x__Host-session=bad; b=2', '__Host-session')).toBeNull();
		expect(readCookie('__Host-session-old=bad', '__Host-session')).toBeNull();
		expect(readCookie(null, 'a')).toBeNull();
		expect(readCookie('a=1; a=2', 'a')).toBe('1');
	});
});
