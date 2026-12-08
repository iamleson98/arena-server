import type { KeyObject } from 'node:crypto';
import { and, count, eq, gt, inArray, isNull, lte } from 'drizzle-orm';
import { z } from 'zod';
import { oauthState, type OAuthPurpose } from '../db/schema.ts';
import { logger } from '../http/logger.ts';
import type { OidcClient } from './config.ts';
import { openSecret, pkceChallenge, randomToken, sealSecret, sha256Hex } from './crypto.ts';
import { UpstreamError, upstreamRequest } from './http-client.ts';
import {
	decodeJwt,
	headerKey,
	verifyDecoded,
	type DecodedJwt,
	type IdTokenClaims
} from './id-token.ts';
import { JwksCache } from './jwks.ts';
import { safeReturnTo } from './return-to.ts';
import type { Conn } from './sessions.ts';

/**
 * OpenID Connect authorization code flow with PKCE (S256), `state` and `nonce`, for Google (the
 * provider is data, see `OidcClient`). A pending sign-in is a hashed, single-use `oauth_state`
 * row that lives 10 minutes; its PKCE verifier is sealed under a secret only the browser cookie
 * holds, so a callback from another browser (login CSRF) or a copy of the database cannot finish
 * it. The code is exchanged with the client secret, the ID token is verified (signature against
 * the provider's JWKS, issuer, audience, expiry, issue time, nonce) and nothing else is kept:
 * no access or refresh token is stored.
 */

/** A pending sign-in lives this long and works once. */
export const OAUTH_STATE_TTL_MS = 10 * 60_000;
/** Expired `oauth_state` rows removed per sign-in start: bounded work, never a table scan. */
export const PURGE_BATCH = 500;
/** Sign-ins talking to the provider at once, process-wide: more are refused, not queued. */
export const MAX_IN_FLIGHT = 8;

/** What the error page can say; chosen from a fixed list, never from request data. */
export const AUTH_FAILURES = [
	'invalid_request',
	'state_invalid',
	'access_denied',
	'provider_unavailable',
	'token_invalid',
	'email_unverified',
	'account_refused',
	'identity_in_use',
	'already_linked',
	'email_in_use',
	'reauth_required',
	'not_configured'
] as const;
export type AuthFailure = (typeof AUTH_FAILURES)[number];

const OPAQUE = /^[A-Za-z0-9_-]{43}$/;
const CODE = /^[\w./~-]{1,1024}$/;

const TokenResponse = z.object({ id_token: z.string().min(1).max(8192) });

let inFlight = 0;
const jwksCaches = new Map<string, JwksCache>();

/** One JWKS cache per provider key set, for the life of the process. */
export function jwksFor(uri: string): JwksCache {
	let cache = jwksCaches.get(uri);
	if (!cache) {
		cache = new JwksCache(uri);
		jwksCaches.set(uri, cache);
	}
	return cache;
}

export type BeginInput = {
	purpose: OAuthPurpose;
	/** The signed-in user, for `link`. */
	userId: number | null;
	returnTo: unknown;
	now: number;
	maxPendingStates: number;
};

/**
 * Starts a sign-in: purges a batch of expired rows, refuses (`null`) when too many are pending,
 * stores the hashed state with the sealed verifier and the nonce hash, and returns the
 * authorization URL plus the browser secret (`binder`) for the `oauth` cookie.
 */
export function beginOidc(
	conn: Conn,
	client: OidcClient,
	input: BeginInput
): { authorizeUrl: string; binder: string } | null {
	conn.delete(oauthState)
		.where(
			inArray(
				oauthState.state,
				conn
					.select({ state: oauthState.state })
					.from(oauthState)
					.where(lte(oauthState.expiresAt, input.now))
					.limit(PURGE_BATCH)
			)
		)
		.run();
	const pending =
		conn
			.select({ rows: count() })
			.from(oauthState)
			.where(gt(oauthState.expiresAt, input.now))
			.get()?.rows ?? 0;
	if (pending >= input.maxPendingStates) return null;

	const state = randomToken(32);
	const verifier = randomToken(32);
	const nonce = randomToken(32);
	const binder = randomToken(32);
	const stateHash = sha256Hex(state);
	conn.insert(oauthState)
		.values({
			state: stateHash,
			provider: client.provider,
			purpose: input.purpose,
			verifier: sealSecret(verifier, binder, stateHash),
			nonceHash: sha256Hex(nonce),
			userId: input.purpose === 'link' ? input.userId : null,
			redirectTo: safeReturnTo(input.returnTo),
			createdAt: input.now,
			expiresAt: input.now + OAUTH_STATE_TTL_MS
		})
		.run();
	const url = new URL(client.authorizationEndpoint);
	url.search = new URLSearchParams({
		response_type: 'code',
		client_id: client.clientId,
		redirect_uri: client.redirectUri,
		scope: 'openid email',
		code_challenge_method: 'S256',
		code_challenge: pkceChallenge(verifier),
		state,
		nonce,
		prompt: 'select_account'
	}).toString();
	return { authorizeUrl: url.toString(), binder };
}

type Claimed = {
	verifier: string;
	nonceHash: string;
	purpose: OAuthPurpose;
	userId: number | null;
	redirectTo: string;
};

/**
 * Consumes a pending sign-in. A well-formed state with a live row is burned (marked used, the
 * sealed verifier scrubbed) by one conditional UPDATE before the browser binding is checked, so
 * it works at most once and a callback from the wrong browser ends that sign-in for good.
 */
function claimState(
	conn: Conn,
	client: OidcClient,
	state: string,
	binder: string | null,
	now: number
): Claimed | null {
	const stateHash = sha256Hex(state);
	const row = conn.select().from(oauthState).where(eq(oauthState.state, stateHash)).get();
	if (!row || row.usedAt !== null || row.expiresAt <= now || row.provider !== client.provider) {
		return null;
	}
	const claimed = conn
		.update(oauthState)
		.set({ usedAt: now, verifier: '' })
		.where(and(eq(oauthState.state, stateHash), isNull(oauthState.usedAt)))
		.run();
	if (claimed.changes !== 1) return null;
	const verifier = openSecret(row.verifier, binder ?? '', stateHash);
	if (verifier === null) return null;
	return {
		verifier,
		nonceHash: row.nonceHash,
		purpose: row.purpose,
		userId: row.userId,
		redirectTo: row.redirectTo
	};
}

async function exchangeCode(
	fetchImpl: typeof fetch,
	client: OidcClient,
	code: string,
	verifier: string
): Promise<string> {
	const { json } = await upstreamRequest(fetchImpl, client.tokenEndpoint, {
		method: 'POST',
		headers: {
			accept: 'application/json',
			'content-type': 'application/x-www-form-urlencoded'
		},
		body: new URLSearchParams({
			grant_type: 'authorization_code',
			code,
			code_verifier: verifier,
			redirect_uri: client.redirectUri,
			client_id: client.clientId,
			client_secret: client.clientSecret
		}).toString()
	});
	const parsed = TokenResponse.safeParse(json);
	if (!parsed.success) throw new UpstreamError('parse');
	return parsed.data.id_token;
}

export type CallbackInput = {
	code: string | null;
	state: string | null;
	/** The provider's `error` query parameter (the person pressed "cancel", say). */
	error: string | null;
	/** The `oauth` cookie value. */
	binder: string | null;
	now: number;
};

export type CallbackResult =
	| {
			ok: true;
			claims: IdTokenClaims;
			purpose: OAuthPurpose;
			userId: number | null;
			redirectTo: string;
	  }
	| { ok: false; reason: AuthFailure };

const refuse = (reason: AuthFailure): CallbackResult => ({ ok: false, reason });

/**
 * Finishes the provider half of a sign-in: state and browser binding, code exchange, ID token
 * verification. What the identity then does (sign in, sign up, link) is `accounts.ts`'s job. At
 * most `MAX_IN_FLIGHT` callbacks talk to the provider at once; failures are logged by kind only.
 */
export async function completeOidc(
	conn: Conn,
	client: OidcClient,
	input: CallbackInput,
	deps: { fetch: typeof fetch; jwks: JwksCache }
): Promise<CallbackResult> {
	if (input.error !== null) {
		return refuse(input.error === 'access_denied' ? 'access_denied' : 'invalid_request');
	}
	const { code, state, now } = input;
	if (code === null || state === null || !CODE.test(code) || !OPAQUE.test(state)) {
		return refuse('invalid_request');
	}
	if (inFlight >= MAX_IN_FLIGHT) return refuse('provider_unavailable');
	inFlight += 1;
	try {
		const claim = claimState(conn, client, state, input.binder, now);
		if (claim === null) return refuse('state_invalid');

		let token: DecodedJwt;
		let key: KeyObject | null;
		try {
			const decoded = decodeJwt(await exchangeCode(deps.fetch, client, code, claim.verifier));
			const header = decoded ? headerKey(decoded.header) : { error: 'malformed' as const };
			if (!decoded || 'error' in header) {
				logger.warn(
					{ reason: 'error' in header ? header.error : 'malformed' },
					'id token refused'
				);
				return refuse('token_invalid');
			}
			token = decoded;
			key = await deps.jwks.key(header.kid, now);
		} catch (error) {
			const kind = error instanceof UpstreamError ? error.kind : 'unknown';
			const status = error instanceof UpstreamError ? error.status : undefined;
			logger.warn({ kind, status }, 'identity provider call failed');
			return refuse('provider_unavailable');
		}
		if (key === null) {
			logger.warn({ reason: 'unknown_key' }, 'id token refused');
			return refuse('token_invalid');
		}
		const verified = verifyDecoded(token, {
			key,
			issuers: client.issuers,
			clientId: client.clientId,
			nonceHash: claim.nonceHash,
			now
		});
		if (!verified.ok) {
			logger.warn({ reason: verified.reason }, 'id token refused');
			return refuse('token_invalid');
		}
		return {
			ok: true,
			claims: verified.claims,
			purpose: claim.purpose,
			userId: claim.userId,
			redirectTo: claim.redirectTo
		};
	} finally {
		inFlight -= 1;
	}
}
