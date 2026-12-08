import { describe, expect, it } from 'vitest';
import {
	AuthConfigError,
	adminIds,
	deployment,
	allowedOrigin,
	oauthSettings
} from '../../src/lib/server/auth/config.ts';
import { cookieOptions, readCookie } from '../../src/lib/server/auth/cookies.ts';

const PROD = {
	ORIGIN: 'https://chess.example.org',
	LICHESS_CLIENT_ID: 'chess-arena',
	NODE_ENV: 'production'
};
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
			cookieNames: { session: '__Host-session', oauth: '__Host-oauth' }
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
		expect(config.cookieNames).toEqual({ session: 'dev-session', oauth: 'dev-oauth' });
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

describe('oauthSettings', () => {
	it('derives the exact redirect_uri and defaults to lichess.org', () => {
		expect(oauthSettings(PROD)).toMatchObject({
			clientId: 'chess-arena',
			lichessBase: 'https://lichess.org',
			redirectUri: 'https://chess.example.org/auth/callback'
		});
		expect(
			oauthSettings({
				...PROD,
				LICHESS_BASE_URL: 'https://lichess.org//',
				LICHESS_USER_AGENT: ' app (a@b.c) '
			})
		).toMatchObject({ lichessBase: 'https://lichess.org', userAgent: 'app (a@b.c)' });
	});

	it('needs a client id and an https Lichess outside the dev mode', () => {
		expect(() => oauthSettings({ ...PROD, LICHESS_CLIENT_ID: '  ' })).toThrow(AuthConfigError);
		expect(() => oauthSettings({ ...PROD, LICHESS_CLIENT_ID: undefined })).toThrow(
			AuthConfigError
		);
		expect(() => oauthSettings({ ...PROD, LICHESS_BASE_URL: 'http://lichess.org' })).toThrow(
			AuthConfigError
		);
		expect(
			oauthSettings({
				...DEV,
				LICHESS_CLIENT_ID: 'x',
				LICHESS_BASE_URL: 'http://127.0.0.1:9999'
			}).lichessBase
		).toBe('http://127.0.0.1:9999');
	});
});

describe('adminIds', () => {
	it('parses a comma list into lowercase ids', () => {
		expect(adminIds({ ADMIN_LICHESS_IDS: 'Boss, Admin1 ,,' })).toEqual(
			new Set(['boss', 'admin1'])
		);
		expect(adminIds({})).toEqual(new Set());
	});

	it.each(['x', 'bo ss', 'boss;drop', '-boss', 'a'.repeat(31), 'adm.in', 'a@b'])(
		'fails on the invalid entry %j instead of skipping it',
		(entry) => {
			expect(() => adminIds({ ADMIN_LICHESS_IDS: `boss,${entry}` })).toThrow(AuthConfigError);
		}
	);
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
		expect(oauthSettings(PROD).maxPendingStates).toBe(20_000);
		expect(oauthSettings({ ...PROD, AUTH_MAX_PENDING_STATES: '500' }).maxPendingStates).toBe(
			500
		);
		for (const bad of ['0', '-1', 'many', '1.5']) {
			expect(() => oauthSettings({ ...PROD, AUTH_MAX_PENDING_STATES: bad })).toThrow(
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
