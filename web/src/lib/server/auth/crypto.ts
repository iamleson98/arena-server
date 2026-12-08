import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes } from 'node:crypto';

const CIPHER = 'aes-256-gcm';
const IV_BYTES = 12;
const TAG_BYTES = 16;

export const sha256Hex = (value: string): string =>
	createHash('sha256').update(value).digest('hex');

/** An unguessable URL-safe token of `bytes` random bytes (32 bytes = 256 bits, 43 characters). */
export const randomToken = (bytes = 32): string => randomBytes(bytes).toString('base64url');

/** RFC 7636 S256: `BASE64URL(SHA256(verifier))`. */
export const pkceChallenge = (verifier: string): string =>
	createHash('sha256').update(verifier).digest('base64url');

/** `HMAC-SHA256(key, message)` as hex. */
export const hmacHex = (key: string | Buffer, message: string): string =>
	createHmac('sha256', key).update(message).digest('hex');

const sealKey = (binder: string): Buffer =>
	createHmac('sha256', binder).update('oauth-verifier-seal').digest();

/**
 * Seals the PKCE verifier with AES-256-GCM under a key derived from the browser's cookie secret.
 * The cookie value is never stored, so a copy of the database alone cannot yield a verifier;
 * `aad` ties the ciphertext to its state row.
 */
export function sealSecret(plain: string, binder: string, aad: string): string {
	const iv = randomBytes(IV_BYTES);
	const cipher = createCipheriv(CIPHER, sealKey(binder), iv);
	cipher.setAAD(Buffer.from(aad));
	const body = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
	return Buffer.concat([iv, body, cipher.getAuthTag()]).toString('base64url');
}

/**
 * Opens a sealed secret; `null` for the wrong cookie secret, a wrong `aad` or any damage. The
 * GCM tag check is the constant-time proof of the browser binding: rows are looked up by hash,
 * so no secret is ever compared with `===`.
 */
export function openSecret(sealed: string, binder: string, aad: string): string | null {
	const raw = Buffer.from(sealed, 'base64url');
	if (raw.length < IV_BYTES + TAG_BYTES) return null;
	try {
		const decipher = createDecipheriv(CIPHER, sealKey(binder), raw.subarray(0, IV_BYTES));
		decipher.setAAD(Buffer.from(aad));
		decipher.setAuthTag(raw.subarray(raw.length - TAG_BYTES));
		return Buffer.concat([
			decipher.update(raw.subarray(IV_BYTES, raw.length - TAG_BYTES)),
			decipher.final()
		]).toString('utf8');
	} catch {
		return null;
	}
}
