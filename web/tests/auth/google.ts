import { generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { GOOGLE_PROVIDER, type OidcClient } from '../../src/lib/server/auth/config.ts';
import { json } from './harness.ts';

/** A Google stand-in: one RSA signing key, ID tokens signed with it, a scripted token endpoint. */

export const CLIENT_ID = '1234-test.apps.googleusercontent.com';
export const CLIENT_SECRET = 'google-client-secret-must-not-leak';
export const GOOGLE_CODE = '4/0AbCdEf-authorization-code_0123456789';
export const SUBJECT = '109876543210987654321';
export const KID = 'test-key-1';

export const CLIENT: OidcClient = {
	...GOOGLE_PROVIDER,
	clientId: CLIENT_ID,
	clientSecret: CLIENT_SECRET,
	redirectUri: 'https://chess.example.org/auth/google/callback'
};

const pair = () => generateKeyPairSync('rsa', { modulusLength: 2048 });
export const SIGNING = pair();
/** Another key with the same `kid`: a token signed with it must not verify. */
export const FORGER = pair();

export const jwkOf = (key: KeyObject, kid = KID): Record<string, unknown> => ({
	...key.export({ format: 'jwk' }),
	kid,
	use: 'sig',
	alg: 'RS256'
});

export const JWKS = { keys: [jwkOf(SIGNING.publicKey)] };

const segment = (value: unknown): string =>
	Buffer.from(JSON.stringify(value)).toString('base64url');

/** A compact RS256 JWS (or whatever `header` says) signed with `key`. */
export function signJwt(
	payload: Record<string, unknown>,
	header: Record<string, unknown> = { alg: 'RS256', kid: KID, typ: 'JWT' },
	key: KeyObject = SIGNING.privateKey
): string {
	const input = `${segment(header)}.${segment(payload)}`;
	return `${input}.${sign('sha256', Buffer.from(input), key).toString('base64url')}`;
}

/** The claims Google puts in an ID token for this sign-in. */
export function claimsFor(
	nonce: string,
	now: number,
	overrides: Record<string, unknown> = {}
): Record<string, unknown> {
	return {
		iss: 'https://accounts.google.com',
		azp: CLIENT_ID,
		aud: CLIENT_ID,
		sub: SUBJECT,
		email: 'Magnus@Example.org',
		email_verified: true,
		iat: Math.floor(now / 1000),
		exp: Math.floor(now / 1000) + 3600,
		nonce,
		...overrides
	};
}

export type GoogleCall = { url: string; method: string; body: string };

/**
 * Google's token and JWKS endpoints. `token` answers the code exchange (by default an ID token
 * for the nonce the authorization URL carried, see `rememberNonce`); `jwks` the key set.
 */
export function fakeGoogle(
	script: {
		token?: (call: GoogleCall) => Response | Promise<Response>;
		jwks?: () => Response;
		now?: () => number;
		claims?: Record<string, unknown>;
	} = {}
) {
	const calls: GoogleCall[] = [];
	let nonce = '';
	const fetchImpl = (async (input: string | URL | Request, init: RequestInit = {}) => {
		const url = String(input);
		const call: GoogleCall = {
			url,
			method: init.method ?? 'GET',
			body: String(init.body ?? '')
		};
		calls.push(call);
		if (url === GOOGLE_PROVIDER.jwksUri) {
			return script.jwks?.() ?? json(JWKS);
		}
		if (url === GOOGLE_PROVIDER.tokenEndpoint) {
			if (script.token) return script.token(call);
			const now = script.now?.() ?? Date.now();
			return json({ id_token: signJwt(claimsFor(nonce, now, script.claims)) });
		}
		return new Response('not found', { status: 404 });
	}) as typeof fetch;
	return {
		fetch: fetchImpl,
		calls,
		/** The nonce of an authorization URL, for the ID token the token endpoint will return. */
		rememberNonce(authorizeUrl: string) {
			nonce = new URL(authorizeUrl).searchParams.get('nonce') ?? '';
			return nonce;
		},
		tokenCalls: () => calls.filter((call) => call.url === GOOGLE_PROVIDER.tokenEndpoint)
	};
}
