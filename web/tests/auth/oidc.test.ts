import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { sha256Hex } from '../../src/lib/server/auth/crypto.ts';
import {
	CLOCK_SKEW_MS,
	MAX_TOKEN_AGE_MS,
	decodeJwt,
	headerKey,
	rsaKeyFromJwk,
	verifyDecoded,
	type ClaimCheck
} from '../../src/lib/server/auth/id-token.ts';
import {
	JwksCache,
	MAX_STALE_MS,
	REFETCH_INTERVAL_MS,
	cacheTtlMs
} from '../../src/lib/server/auth/jwks.ts';
import {
	MAX_IN_FLIGHT,
	OAUTH_STATE_TTL_MS,
	beginOidc,
	completeOidc,
	type CallbackInput
} from '../../src/lib/server/auth/oidc.ts';
import type { Db } from '../../src/lib/server/db/connection.ts';
import { oauthState } from '../../src/lib/server/db/schema.ts';
import {
	CLIENT,
	CLIENT_ID,
	CLIENT_SECRET,
	FORGER,
	GOOGLE_CODE,
	JWKS,
	KID,
	SIGNING,
	SUBJECT,
	claimsFor,
	fakeGoogle,
	jwkOf,
	signJwt
} from './google.ts';
import { json, memoryDb, seedUser } from './harness.ts';

const NOW = 1_800_000_000_000;
const NONCE = 'n'.repeat(43);
const CHECK: ClaimCheck = {
	key: SIGNING.publicKey,
	issuers: CLIENT.issuers,
	clientId: CLIENT_ID,
	nonceHash: sha256Hex(NONCE),
	now: NOW
};

const verifyToken = (token: string, check: Partial<ClaimCheck> = {}) => {
	const decoded = decodeJwt(token);
	if (!decoded) throw new Error('undecodable token');
	return verifyDecoded(decoded, { ...CHECK, ...check });
};
const reasonOf = (claims: Record<string, unknown>, check: Partial<ClaimCheck> = {}) => {
	const result = verifyToken(signJwt(claimsFor(NONCE, NOW, claims)), check);
	return result.ok ? 'ok' : result.reason;
};

describe('ID token verification', () => {
	it('accepts a genuine token and returns the subject and the verified, lower-cased email', () => {
		expect(verifyToken(signJwt(claimsFor(NONCE, NOW)))).toEqual({
			ok: true,
			claims: { subject: SUBJECT, email: 'magnus@example.org', emailVerified: true }
		});
		expect(reasonOf({ iss: 'accounts.google.com' })).toBe('ok');
		expect(reasonOf({ azp: undefined })).toBe('ok');
		const legacy = verifyToken(signJwt(claimsFor(NONCE, NOW, { email_verified: 'true' })));
		expect(legacy.ok && legacy.claims.emailVerified).toBe(true);
	});

	it('refuses a bad signature: another key under the same kid, or a tampered payload', () => {
		const forged = signJwt(claimsFor(NONCE, NOW), undefined, FORGER.privateKey);
		expect(verifyToken(forged)).toEqual({ ok: false, reason: 'signature' });
		const [header, , signature] = signJwt(claimsFor(NONCE, NOW)).split('.');
		const payload = Buffer.from(
			JSON.stringify(claimsFor(NONCE, NOW, { sub: 'someone-else' }))
		).toString('base64url');
		expect(verifyToken(`${header}.${payload}.${signature}`)).toEqual({
			ok: false,
			reason: 'signature'
		});
	});

	it.each([
		['issuer', { iss: 'https://evil.example' }],
		['issuer', { iss: undefined }],
		['audience', { aud: 'another-client' }],
		['audience', { aud: ['another-client'] }],
		['audience', { aud: [CLIENT_ID, 'another-client'], azp: undefined }],
		['audience', { aud: [CLIENT_ID, 'another-client'], azp: 'another-client' }],
		['audience', { azp: 'another-client' }],
		['audience', { aud: undefined }],
		['malformed', { exp: undefined }],
		['malformed', { iat: 'yesterday' }],
		['malformed', { nbf: 'soon' }],
		['expired', { exp: (NOW - CLOCK_SKEW_MS) / 1000 }],
		['not_yet_valid', { iat: (NOW + CLOCK_SKEW_MS + 1000) / 1000 }],
		['not_yet_valid', { nbf: (NOW + CLOCK_SKEW_MS + 1000) / 1000 }],
		['stale', { iat: (NOW - MAX_TOKEN_AGE_MS - CLOCK_SKEW_MS - 1000) / 1000 }],
		['nonce', { nonce: 'a-replayed-nonce-from-another-sign-in-0000000' }],
		['nonce', { nonce: undefined }],
		['subject', { sub: '' }],
		['subject', { sub: 'has space' }],
		['subject', { sub: 42 }]
	])('refuses %s: %j', (reason, claims) => {
		expect(reasonOf(claims)).toBe(reason);
	});

	it('tolerates a minute of clock difference, not more', () => {
		expect(reasonOf({ exp: (NOW - CLOCK_SKEW_MS + 1000) / 1000 })).toBe('ok');
		expect(reasonOf({ iat: (NOW + CLOCK_SKEW_MS - 1000) / 1000 })).toBe('ok');
	});

	it('treats an unverified or missing email as unverified', () => {
		const unverified = verifyToken(signJwt(claimsFor(NONCE, NOW, { email_verified: false })));
		expect(unverified.ok && unverified.claims.emailVerified).toBe(false);
		const none = verifyToken(signJwt(claimsFor(NONCE, NOW, { email: undefined })));
		expect(none.ok && none.claims).toEqual({
			subject: SUBJECT,
			email: null,
			emailVerified: false
		});
	});

	it('pins RS256 and refuses odd headers', () => {
		expect(headerKey({ alg: 'RS256', kid: KID })).toEqual({ kid: KID });
		expect(headerKey({ alg: 'none', kid: KID })).toEqual({ error: 'algorithm' });
		expect(headerKey({ alg: 'HS256', kid: KID })).toEqual({ error: 'algorithm' });
		expect(headerKey({ alg: 'RS256' })).toEqual({ error: 'malformed' });
		expect(headerKey({ alg: 'RS256', kid: KID, typ: 'at+jwt' })).toEqual({
			error: 'malformed'
		});
		expect(headerKey({ alg: 'RS256', kid: KID, crit: ['exp'] })).toEqual({
			error: 'malformed'
		});
	});

	it('decodes three base64url JSON segments only', () => {
		expect(decodeJwt('a.b')).toBeNull();
		expect(decodeJwt('a.b.c.d')).toBeNull();
		expect(decodeJwt('%%%.e30.AA')).toBeNull();
		expect(decodeJwt(`${Buffer.from('[1]').toString('base64url')}.e30.AA`)).toBeNull();
		expect(decodeJwt('x'.repeat(9000))).toBeNull();
	});

	it('accepts RSA signing keys of 2048 bits or more only', () => {
		expect(rsaKeyFromJwk(jwkOf(SIGNING.publicKey))?.kid).toBe(KID);
		expect(rsaKeyFromJwk({ ...jwkOf(SIGNING.publicKey), use: 'enc' })).toBeNull();
		expect(rsaKeyFromJwk({ ...jwkOf(SIGNING.publicKey), alg: 'RS512' })).toBeNull();
		expect(rsaKeyFromJwk({ kty: 'EC', kid: 'x', crv: 'P-256' })).toBeNull();
		expect(rsaKeyFromJwk({ ...jwkOf(SIGNING.publicKey), n: 'AQAB' })).toBeNull();
	});
});

describe('JWKS cache', () => {
	it('clamps the Cache-Control lifetime to 5 minutes .. 24 hours', () => {
		expect(cacheTtlMs('public, max-age=21600, must-revalidate')).toBe(21_600_000);
		expect(cacheTtlMs('max-age=10')).toBe(300_000);
		expect(cacheTtlMs('max-age=999999999')).toBe(86_400_000);
		expect(cacheTtlMs(null)).toBe(3_600_000);
	});

	it('fetches once while fresh, refetches for an unknown kid at most once a minute', async () => {
		let fetches = 0;
		let set = JWKS;
		const cache = new JwksCache(
			CLIENT.jwksUri,
			() =>
				(async () => {
					fetches += 1;
					return new Response(JSON.stringify(set), {
						headers: {
							'content-type': 'application/json',
							'cache-control': 'max-age=3600'
						}
					});
				}) as typeof fetch
		);
		expect(await cache.key(KID, NOW)).not.toBeNull();
		expect(await cache.key(KID, NOW + 1000)).not.toBeNull();
		expect(fetches).toBe(1);
		// a rotation: the new kid is not known yet, one refetch picks it up
		expect(await cache.key('rotated', NOW + 2000)).toBeNull();
		expect(fetches).toBe(1); // within a minute of the last fetch
		set = { keys: [...JWKS.keys, jwkOf(FORGER.publicKey, 'rotated')] };
		expect(await cache.key('rotated', NOW + REFETCH_INTERVAL_MS + 1)).not.toBeNull();
		expect(fetches).toBe(2);
		expect(await cache.key(KID, NOW + 3_600_000 + REFETCH_INTERVAL_MS + 2)).not.toBeNull();
		expect(fetches).toBe(3);
	});

	it('keeps serving the cached keys for up to 24 hours while the provider fails', async () => {
		let fetches = 0;
		let failing = false;
		const cache = new JwksCache(
			CLIENT.jwksUri,
			() =>
				(async () => {
					fetches += 1;
					if (failing) throw new TypeError('fetch failed');
					return new Response(JSON.stringify(JWKS), {
						headers: {
							'content-type': 'application/json',
							'cache-control': 'max-age=3600'
						}
					});
				}) as typeof fetch
		);
		expect(await cache.key(KID, NOW)).not.toBeNull();
		failing = true;
		const expired = NOW + 3_600_000;
		expect(await cache.key(KID, expired)).not.toBeNull();
		expect(fetches).toBe(2);
		// the next attempt waits a minute
		expect(await cache.key(KID, expired + 1000)).not.toBeNull();
		expect(fetches).toBe(2);
		expect(await cache.key(KID, expired + REFETCH_INTERVAL_MS)).not.toBeNull();
		expect(fetches).toBe(3);
		// past the bound, the failure is the caller's again
		await expect(cache.key(KID, expired + MAX_STALE_MS + 1)).rejects.toThrow();
		failing = false;
		expect(await cache.key(KID, expired + MAX_STALE_MS + 2)).not.toBeNull();
	});

	it('never replaces the cached keys with a set that has no usable key', async () => {
		let set: unknown = JWKS;
		const cache = new JwksCache(
			CLIENT.jwksUri,
			() =>
				(async () =>
					new Response(JSON.stringify(set), {
						headers: {
							'content-type': 'application/json',
							'cache-control': 'max-age=3600'
						}
					})) as typeof fetch
		);
		expect(await cache.key(KID, NOW)).not.toBeNull();
		// a rotation lookup meets an empty set: the provider's failure, and the keys stay
		set = { keys: [] };
		await expect(cache.key('rotated', NOW + REFETCH_INTERVAL_MS)).rejects.toThrow();
		expect(await cache.key(KID, NOW + REFETCH_INTERVAL_MS + 1)).not.toBeNull();
		// after expiry, every unusable answer leaves the cached keys serving
		const expired = NOW + 3_600_000;
		for (const [index, unusable] of [
			{ keys: [] },
			{ keys: [{ ...jwkOf(SIGNING.publicKey), use: 'enc' }] },
			{ nothing: true }
		].entries()) {
			set = unusable;
			expect(await cache.key(KID, expired + index * REFETCH_INTERVAL_MS)).not.toBeNull();
		}
	});

	it('shares one request between concurrent callers', async () => {
		let fetches = 0;
		const cache = new JwksCache(
			CLIENT.jwksUri,
			() =>
				(async () => {
					fetches += 1;
					await new Promise((resolve) => setTimeout(resolve, 5));
					return json(JWKS);
				}) as typeof fetch
		);
		await Promise.all([cache.key(KID, NOW), cache.key(KID, NOW), cache.key(KID, NOW)]);
		expect(fetches).toBe(1);
	});
});

describe('the OIDC code flow', () => {
	let db: Db;
	beforeEach(() => {
		db = memoryDb();
	});
	afterEach(() => db.$client.close());

	const begin = (overrides: Partial<Parameters<typeof beginOidc>[2]> = {}) => {
		const started = beginOidc(db, CLIENT, {
			purpose: 'signin',
			userId: null,
			returnTo: '/standings',
			now: NOW,
			maxPendingStates: 100,
			...overrides
		});
		if (!started) throw new Error('refused');
		const url = new URL(started.authorizeUrl);
		return { ...started, url, state: url.searchParams.get('state') ?? '' };
	};

	const finish = (
		started: ReturnType<typeof begin>,
		google: ReturnType<typeof fakeGoogle>,
		input: Partial<CallbackInput> = {}
	) => {
		google.rememberNonce(started.authorizeUrl);
		return completeOidc(
			db,
			CLIENT,
			{
				code: GOOGLE_CODE,
				state: started.state,
				error: null,
				binder: started.binder,
				now: NOW + 1000,
				...input
			},
			{ fetch: google.fetch, jwks: new JwksCache(CLIENT.jwksUri, () => google.fetch) }
		);
	};

	it('sends PKCE S256, state, nonce and the exact redirect, and stores only hashes', () => {
		const started = begin();
		const params = started.url.searchParams;
		expect(`${started.url.origin}${started.url.pathname}`).toBe(CLIENT.authorizationEndpoint);
		expect(Object.fromEntries(params)).toMatchObject({
			response_type: 'code',
			client_id: CLIENT_ID,
			redirect_uri: CLIENT.redirectUri,
			scope: 'openid email',
			code_challenge_method: 'S256'
		});
		expect(params.get('code_challenge')).toMatch(/^[A-Za-z0-9_-]{43}$/);
		expect(params.get('nonce')).toMatch(/^[A-Za-z0-9_-]{43}$/);
		expect(started.url.toString()).not.toContain(CLIENT_SECRET);
		const [row] = db.select().from(oauthState).all();
		expect(row.state).toBe(sha256Hex(started.state));
		expect(row.nonceHash).toBe(sha256Hex(params.get('nonce') ?? ''));
		expect(row.verifier).not.toContain(started.binder);
		expect(row.expiresAt).toBe(NOW + OAUTH_STATE_TTL_MS);
		expect(row.redirectTo).toBe('/standings');
	});

	it('finishes once: code exchange with the verifier, then a verified identity', async () => {
		const started = begin();
		const google = fakeGoogle({ now: () => NOW });
		const result = await finish(started, google);
		expect(result).toEqual({
			ok: true,
			claims: { subject: SUBJECT, email: 'magnus@example.org', emailVerified: true },
			purpose: 'signin',
			userId: null,
			redirectTo: '/standings'
		});
		const [exchange] = google.tokenCalls();
		const body = new URLSearchParams(exchange.body);
		expect(body.get('code')).toBe(GOOGLE_CODE);
		expect(body.get('code_verifier')).toMatch(/^[A-Za-z0-9_-]{43}$/);
		expect(body.get('client_secret')).toBe(CLIENT_SECRET);
		// the state is burned: the same callback again is refused before any call to Google
		expect(await finish(started, google)).toEqual({ ok: false, reason: 'state_invalid' });
		expect(google.tokenCalls()).toHaveLength(1);
		expect(db.select().from(oauthState).get()?.verifier).toBe('');
	});

	it('refuses a callback from another browser and burns the state anyway', async () => {
		const started = begin();
		const google = fakeGoogle({ now: () => NOW });
		expect(await finish(started, google, { binder: null })).toEqual({
			ok: false,
			reason: 'state_invalid'
		});
		expect(await finish(started, google)).toEqual({ ok: false, reason: 'state_invalid' });
		expect(google.calls).toHaveLength(0);
	});

	it('refuses a replayed ID token: the nonce of another sign-in', async () => {
		const first = begin();
		const stolenNonce = new URL(first.authorizeUrl).searchParams.get('nonce') ?? '';
		const second = begin();
		const google = fakeGoogle({
			token: () => json({ id_token: signJwt(claimsFor(stolenNonce, NOW)) })
		});
		expect(await finish(second, google)).toEqual({ ok: false, reason: 'token_invalid' });
	});

	it('refuses an expired state, a bad state or code, and the provider error', async () => {
		const google = fakeGoogle({ now: () => NOW });
		const late = begin();
		expect(await finish(late, google, { now: NOW + OAUTH_STATE_TTL_MS })).toEqual({
			ok: false,
			reason: 'state_invalid'
		});
		expect(await finish(begin(), google, { state: 'short' })).toEqual({
			ok: false,
			reason: 'invalid_request'
		});
		expect(await finish(begin(), google, { code: null })).toEqual({
			ok: false,
			reason: 'invalid_request'
		});
		expect(await finish(begin(), google, { code: 'a b' })).toEqual({
			ok: false,
			reason: 'invalid_request'
		});
		expect(await finish(begin(), google, { error: 'access_denied' })).toEqual({
			ok: false,
			reason: 'access_denied'
		});
		expect(await finish(begin(), google, { error: 'server_error' })).toEqual({
			ok: false,
			reason: 'invalid_request'
		});
		expect(google.calls).toHaveLength(0);
	});

	it('maps Google failures to provider_unavailable and bad tokens to token_invalid', async () => {
		const down = fakeGoogle({ token: () => json({ error: 'invalid_grant' }, 400) });
		expect(await finish(begin(), down)).toEqual({ ok: false, reason: 'provider_unavailable' });
		const garbage = fakeGoogle({ token: () => json({ access_token: 'x' }) });
		expect(await finish(begin(), garbage)).toEqual({
			ok: false,
			reason: 'provider_unavailable'
		});
		const unsigned = fakeGoogle({
			token: () => json({ id_token: signJwt(claimsFor('x', NOW), { alg: 'none', kid: KID }) })
		});
		expect(await finish(begin(), unsigned)).toEqual({ ok: false, reason: 'token_invalid' });
		const unknownKey = fakeGoogle({
			token: () =>
				json({ id_token: signJwt(claimsFor('x', NOW), { alg: 'RS256', kid: 'unknown' }) })
		});
		expect(await finish(begin(), unknownKey)).toEqual({ ok: false, reason: 'token_invalid' });
		const forged = fakeGoogle({ now: () => NOW });
		const started = begin();
		const nonce = forged.rememberNonce(started.authorizeUrl);
		const forgedFetch = fakeGoogle({
			token: () =>
				json({ id_token: signJwt(claimsFor(nonce, NOW), undefined, FORGER.privateKey) })
		});
		expect(await finish(started, forgedFetch)).toEqual({ ok: false, reason: 'token_invalid' });
	});

	it('remembers who started a link, and refuses new sign-ins past the pending limit', () => {
		seedUser(db, 7);
		begin({ purpose: 'link', userId: 7 });
		expect(db.select().from(oauthState).get()).toMatchObject({ purpose: 'link', userId: 7 });
		// a sign-in never carries a user id
		begin({ purpose: 'signin', userId: 7 });
		expect(db.select().from(oauthState).all()[1]).toMatchObject({ userId: null });
		expect(
			beginOidc(db, CLIENT, {
				purpose: 'signin',
				userId: null,
				returnTo: '/',
				now: NOW,
				maxPendingStates: 2
			})
		).toBeNull();
		// expired rows do not count and are purged by the next start
		expect(
			beginOidc(db, CLIENT, {
				purpose: 'signin',
				userId: null,
				returnTo: '/',
				now: NOW + OAUTH_STATE_TTL_MS,
				maxPendingStates: 2
			})
		).not.toBeNull();
		expect(db.select().from(oauthState).all()).toHaveLength(1);
	});

	it('lets at most MAX_IN_FLIGHT callbacks talk to Google at once', async () => {
		let release: () => void = () => {};
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const slow = fakeGoogle({
			token: async () => {
				await gate;
				return json({ error: 'slow' }, 503);
			}
		});
		const running = Array.from({ length: MAX_IN_FLIGHT }, () => finish(begin(), slow));
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(await finish(begin(), slow)).toEqual({ ok: false, reason: 'provider_unavailable' });
		expect(slow.tokenCalls()).toHaveLength(MAX_IN_FLIGHT);
		release();
		await Promise.all(running);
	});
});
