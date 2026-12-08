import { createPublicKey, verify, type KeyObject } from 'node:crypto';
import { z } from 'zod';
import { logger } from '../../http/logger.ts';
import { safeErrorMessage } from '../scrub.ts';

/** The keys are cached for an hour; during an outage they are served for this much longer. */
export const JWKS_TTL_MS = 3_600_000;
export const JWKS_STALE_MS = 15 * 60_000;
/** An unknown `kid` triggers at most one refresh per minute (a flood of bogus kids stays cheap). */
export const KID_REFRESH_COOLDOWN_MS = 60_000;
/** After a failed refresh, the next attempt waits this long (the outage is not hammered). */
export const FAILURE_BACKOFF_MS = 10_000;
const FETCH_TIMEOUT_MS = 3_000;
const MAX_JWKS_CHARS = 256 * 1024;
const MAX_TOKEN_CHARS = 8192;
const MIN_MODULUS_BITS = 2048;
/** `exp` and `nbf` are honoured with this much clock skew. */
export const SKEW_SECONDS = 60;
const COMPACT_JWT = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
// eslint-disable-next-line no-control-regex -- strips control characters from a logged identity
const CONTROL = /[\u0000-\u001f\u007f]/g;

export type AccessFailure =
	| 'missing'
	| 'malformed'
	| 'bad_algorithm'
	| 'unknown_key'
	| 'keys_unavailable'
	| 'bad_signature'
	| 'expired'
	| 'not_yet_valid'
	| 'bad_issuer'
	| 'bad_audience';

export type AccessVerdict =
	{ ok: true; email: string | null } | { ok: false; reason: AccessFailure };

const Header = z.object({ alg: z.string(), kid: z.string().min(1).max(128) });
const Claims = z.object({
	iss: z.string(),
	aud: z.union([z.string(), z.array(z.string())]),
	exp: z.number(),
	nbf: z.number().optional(),
	email: z.string().optional()
});
const Jwk = z.object({
	kty: z.literal('RSA'),
	kid: z.string().min(1).max(128),
	n: z.string().min(1),
	e: z.string().min(1),
	alg: z.string().optional(),
	use: z.string().optional()
});
const Jwks = z.object({ keys: z.array(z.unknown()) });

/** The usable RS256 keys of a JWKS document; an item that is not one is skipped and counted. */
function parseJwks(text: string): Map<string, KeyObject> {
	const keys = new Map<string, KeyObject>();
	const document = Jwks.parse(JSON.parse(text));
	let skipped = 0;
	for (const item of document.keys) {
		const jwk = Jwk.safeParse(item);
		if (
			!jwk.success ||
			(jwk.data.alg ?? 'RS256') !== 'RS256' ||
			(jwk.data.use ?? 'sig') !== 'sig'
		) {
			skipped += 1;
			continue;
		}
		try {
			const key = createPublicKey({
				key: { kty: 'RSA', n: jwk.data.n, e: jwk.data.e },
				format: 'jwk'
			});
			if ((key.asymmetricKeyDetails?.modulusLength ?? 0) < MIN_MODULUS_BITS)
				throw new Error('weak key');
			keys.set(jwk.data.kid, key);
		} catch {
			skipped += 1;
		}
	}
	if (skipped > 0) logger.warn({ skipped }, 'skipped unusable Cloudflare Access keys');
	return keys;
}

const decodeSegment = <T extends z.ZodType>(segment: string, schema: T): z.infer<T> | null => {
	try {
		const parsed = schema.safeParse(
			JSON.parse(Buffer.from(segment, 'base64url').toString('utf8'))
		);
		return parsed.success ? parsed.data : null;
	} catch {
		return null;
	}
};

/**
 * Verifies the `Cf-Access-Jwt-Assertion` JWT of Cloudflare Access: RS256 only (the algorithm is
 * fixed here, never taken from the token, so `none` and HMAC-with-the-public-key confusion are
 * impossible), signature against the team's JWKS, then `iss`, `aud`, `exp` and `nbf`. The JWKS
 * (`https://<team>/cdn-cgi/access/certs`) is cached an hour, a rotation (unknown `kid`) forces
 * a refresh at most once a minute, and an outage is bridged for 15 more minutes before the gate
 * fails closed. The clock is passed in; `fetch` is looked up on every call (tests replace it).
 */
export class AccessVerifier {
	readonly #issuer: string;
	readonly #audience: string;
	readonly #certsUrl: string;
	#keys = new Map<string, KeyObject>();
	#fetchedAt: number | null = null;
	#lastAttemptAt: number | null = null;
	#failedAt: number | null = null;
	#inflight: Promise<boolean> | null = null;

	constructor(settings: { teamDomain: string; aud: string }) {
		this.#issuer = `https://${settings.teamDomain}`;
		this.#audience = settings.aud;
		this.#certsUrl = `https://${settings.teamDomain}/cdn-cgi/access/certs`;
	}

	async verify(token: string | null | undefined, now: number): Promise<AccessVerdict> {
		const deny = (reason: AccessFailure): AccessVerdict => ({ ok: false, reason });
		if (!token) return deny('missing');
		if (token.length > MAX_TOKEN_CHARS || !COMPACT_JWT.test(token)) return deny('malformed');
		const [head, body, signature] = token.split('.') as [string, string, string];
		const header = decodeSegment(head, Header);
		if (!header) return deny('malformed');
		if (header.alg !== 'RS256') return deny('bad_algorithm');

		const key = await this.#keyFor(header.kid, now);
		if (key === 'unavailable') return deny('keys_unavailable');
		if (key === 'unknown') return deny('unknown_key');
		let signed: boolean;
		try {
			signed = verify(
				'RSA-SHA256',
				Buffer.from(`${head}.${body}`),
				key,
				Buffer.from(signature, 'base64url')
			);
		} catch {
			signed = false;
		}
		if (!signed) return deny('bad_signature');

		const claims = decodeSegment(body, Claims);
		if (!claims) return deny('malformed');
		if (claims.iss !== this.#issuer) return deny('bad_issuer');
		const audiences = typeof claims.aud === 'string' ? [claims.aud] : claims.aud;
		if (!audiences.includes(this.#audience)) return deny('bad_audience');
		const seconds = Math.floor(now / 1000);
		if (seconds >= claims.exp + SKEW_SECONDS) return deny('expired');
		if (claims.nbf !== undefined && claims.nbf - SKEW_SECONDS > seconds)
			return deny('not_yet_valid');
		const email = claims.email?.replace(CONTROL, '').trim() ?? '';
		return { ok: true, email: email !== '' && email.length <= 254 ? email : null };
	}

	#age(now: number): number {
		return this.#fetchedAt === null ? Infinity : now - this.#fetchedAt;
	}

	async #keyFor(kid: string, now: number): Promise<KeyObject | 'unavailable' | 'unknown'> {
		if (this.#age(now) >= JWKS_TTL_MS) {
			const backingOff = this.#failedAt !== null && now - this.#failedAt < FAILURE_BACKOFF_MS;
			if (!backingOff) await this.#refresh(now);
			if (this.#age(now) >= JWKS_TTL_MS + JWKS_STALE_MS) return 'unavailable';
		}
		const known = this.#keys.get(kid);
		if (known) return known;
		// not in the set: the team may have rotated its signing key; look again, but only so often
		if (this.#lastAttemptAt === null || now - this.#lastAttemptAt >= KID_REFRESH_COOLDOWN_MS) {
			await this.#refresh(now);
			return this.#keys.get(kid) ?? 'unknown';
		}
		return 'unknown';
	}

	/** One fetch at a time: concurrent callers share it. */
	#refresh(now: number): Promise<boolean> {
		if (this.#inflight) return this.#inflight;
		this.#lastAttemptAt = now;
		const run = this.#download(now).finally(() => {
			this.#inflight = null;
		});
		this.#inflight = run;
		return run;
	}

	async #download(now: number): Promise<boolean> {
		try {
			const response = await globalThis.fetch(this.#certsUrl, {
				headers: { accept: 'application/json' },
				redirect: 'error',
				signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
			});
			if (!response.ok) throw new Error(`certs answered ${response.status}`);
			const text = await response.text();
			if (text.length > MAX_JWKS_CHARS) throw new Error('certs document too large');
			const keys = parseJwks(text);
			if (keys.size === 0) throw new Error('certs document has no usable key');
			this.#keys = keys;
			this.#fetchedAt = now;
			this.#failedAt = null;
			return true;
		} catch (error) {
			this.#failedAt = now;
			logger.warn(
				{ detail: safeErrorMessage(error) },
				'could not refresh the Cloudflare Access keys'
			);
			return false;
		}
	}
}
