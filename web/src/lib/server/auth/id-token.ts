import { createPublicKey, timingSafeEqual, verify, type KeyObject } from 'node:crypto';
import { sha256Hex } from './crypto.ts';

/**
 * OpenID Connect ID tokens (RS256 JWTs), verified with `node:crypto` only. Every check is
 * explicit: the algorithm is pinned (no `none`, no HMAC with a public key as the secret), the
 * signature must verify with the provider's published key for the token's `kid`, and the claims
 * `iss`, `aud`/`azp`, `exp`, `iat`, `nbf`, `nonce` and `sub` are all checked.
 */

export type IdTokenFailure =
	| 'malformed'
	| 'algorithm'
	| 'unknown_key'
	| 'signature'
	| 'issuer'
	| 'audience'
	| 'expired'
	| 'not_yet_valid'
	| 'stale'
	| 'nonce'
	| 'subject';

export type IdTokenClaims = {
	subject: string;
	email: string | null;
	emailVerified: boolean;
};

export type DecodedJwt = {
	header: Record<string, unknown>;
	payload: Record<string, unknown>;
	signingInput: string;
	signature: Buffer;
};

const SEGMENT = /^[A-Za-z0-9_-]+$/;
const MAX_TOKEN_CHARS = 8192;
/** Clock difference tolerated between us and the provider. */
export const CLOCK_SKEW_MS = 60_000;
/** An ID token is issued by the token endpoint during the sign-in: older ones are refused. */
export const MAX_TOKEN_AGE_MS = 10 * 60_000;
const SUBJECT = /^[\x21-\x7e]{1,255}$/;
const EMAIL_MAX = 254;

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === 'object' && value !== null && !Array.isArray(value);

function parseSegment(segment: string): Record<string, unknown> | null {
	try {
		const value: unknown = JSON.parse(Buffer.from(segment, 'base64url').toString('utf8'));
		return isRecord(value) ? value : null;
	} catch {
		return null;
	}
}

/** Splits a compact JWS; `null` for anything that is not three base64url segments of JSON. */
export function decodeJwt(token: string): DecodedJwt | null {
	if (token.length > MAX_TOKEN_CHARS) return null;
	const parts = token.split('.');
	if (parts.length !== 3 || !parts.every((part) => SEGMENT.test(part))) return null;
	const [head, body, signature] = parts as [string, string, string];
	const header = parseSegment(head);
	const payload = parseSegment(body);
	if (!header || !payload) return null;
	return {
		header,
		payload,
		signingInput: `${head}.${body}`,
		signature: Buffer.from(signature, 'base64url')
	};
}

/** The `kid` of an RS256 header, or the reason the header is refused. */
export function headerKey(
	header: Record<string, unknown>
): { kid: string } | { error: IdTokenFailure } {
	if (header.alg !== 'RS256') return { error: 'algorithm' };
	if (header.typ !== undefined && header.typ !== 'JWT') return { error: 'malformed' };
	if (header.crit !== undefined) return { error: 'malformed' };
	if (typeof header.kid !== 'string' || header.kid.length === 0 || header.kid.length > 256) {
		return { error: 'malformed' };
	}
	return { kid: header.kid };
}

/**
 * An RSA signing key from a JWK, or `null` when the JWK is not one we accept (another key type,
 * an encryption key, another algorithm, or a modulus under 2048 bits).
 */
export function rsaKeyFromJwk(jwk: unknown): { kid: string; key: KeyObject } | null {
	if (!isRecord(jwk)) return null;
	const { kty, kid, n, e, use, alg } = jwk;
	if (kty !== 'RSA' || typeof kid !== 'string' || typeof n !== 'string' || typeof e !== 'string')
		return null;
	if (use !== undefined && use !== 'sig') return null;
	if (alg !== undefined && alg !== 'RS256') return null;
	try {
		const key = createPublicKey({ key: { kty: 'RSA', n, e }, format: 'jwk' });
		const bits = key.asymmetricKeyDetails?.modulusLength ?? 0;
		return bits >= 2048 ? { kid, key } : null;
	} catch {
		return null;
	}
}

const seconds = (value: unknown): number | null =>
	typeof value === 'number' && Number.isFinite(value) ? value * 1000 : null;

const sameHash = (a: string, b: string): boolean => {
	const left = Buffer.from(a, 'hex');
	const right = Buffer.from(b, 'hex');
	return left.length === 32 && right.length === 32 && timingSafeEqual(left, right);
};

export type ClaimCheck = {
	key: KeyObject;
	issuers: readonly string[];
	clientId: string;
	/** SHA-256 (hex) of the nonce this sign-in sent. */
	nonceHash: string;
	now: number;
};

/** Verifies the signature and every claim of a decoded RS256 token. */
export function verifyDecoded(
	token: DecodedJwt,
	check: ClaimCheck
): { ok: true; claims: IdTokenClaims } | { ok: false; reason: IdTokenFailure } {
	const fail = (reason: IdTokenFailure) => ({ ok: false as const, reason });
	if (!verify('sha256', Buffer.from(token.signingInput), check.key, token.signature)) {
		return fail('signature');
	}
	const p = token.payload;
	if (typeof p.iss !== 'string' || !check.issuers.includes(p.iss)) return fail('issuer');

	const audiences = typeof p.aud === 'string' ? [p.aud] : Array.isArray(p.aud) ? p.aud : null;
	if (!audiences || !audiences.includes(check.clientId)) return fail('audience');
	if (audiences.length > 1 && p.azp !== check.clientId) return fail('audience');
	if (p.azp !== undefined && p.azp !== check.clientId) return fail('audience');

	const exp = seconds(p.exp);
	const iat = seconds(p.iat);
	const nbf = p.nbf === undefined ? null : seconds(p.nbf);
	if (exp === null || iat === null || (p.nbf !== undefined && nbf === null)) {
		return fail('malformed');
	}
	if (check.now >= exp + CLOCK_SKEW_MS) return fail('expired');
	if (iat > check.now + CLOCK_SKEW_MS || (nbf !== null && nbf > check.now + CLOCK_SKEW_MS)) {
		return fail('not_yet_valid');
	}
	if (check.now - iat > MAX_TOKEN_AGE_MS + CLOCK_SKEW_MS) return fail('stale');

	if (typeof p.nonce !== 'string' || !sameHash(sha256Hex(p.nonce), check.nonceHash)) {
		return fail('nonce');
	}
	if (typeof p.sub !== 'string' || !SUBJECT.test(p.sub)) return fail('subject');

	const email =
		typeof p.email === 'string' && p.email.length <= EMAIL_MAX ? p.email.toLowerCase() : null;
	// Google has sent `email_verified` as the string "true" in the past.
	const emailVerified =
		email !== null && (p.email_verified === true || p.email_verified === 'true');
	return { ok: true, claims: { subject: p.sub, email, emailVerified } };
}
