import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

const CIPHER = 'aes-256-gcm';
const VERSION = 1;
const IV_BYTES = 12;
const TAG_BYTES = 16;

const aad = (context: string, userId: number): Buffer =>
	Buffer.from(`${context}:v${VERSION}:${userId}`);

/**
 * AES-256-GCM with a random IV. The AAD carries the format version, a context (so a sealed TOTP
 * secret is not a valid enrolment blob and the reverse) and the user id, so a ciphertext
 * cannot be moved to another account's row. Output: base64url of version byte, IV, ciphertext, tag.
 */
export function sealBytes(plain: Uint8Array, key: Buffer, context: string, userId: number): string {
	const iv = randomBytes(IV_BYTES);
	const cipher = createCipheriv(CIPHER, key, iv);
	cipher.setAAD(aad(context, userId));
	const body = Buffer.concat([cipher.update(plain), cipher.final()]);
	return Buffer.concat([Buffer.from([VERSION]), iv, body, cipher.getAuthTag()]).toString(
		'base64url'
	);
}

/** `null` for another key, context or account, an unknown version or any damage. */
export function openBytes(
	sealed: string,
	key: Buffer,
	context: string,
	userId: number
): Buffer | null {
	const raw = Buffer.from(sealed, 'base64url');
	if (raw.length < 1 + IV_BYTES + TAG_BYTES || raw[0] !== VERSION) return null;
	try {
		const decipher = createDecipheriv(CIPHER, key, raw.subarray(1, 1 + IV_BYTES));
		decipher.setAAD(aad(context, userId));
		decipher.setAuthTag(raw.subarray(raw.length - TAG_BYTES));
		return Buffer.concat([
			decipher.update(raw.subarray(1 + IV_BYTES, raw.length - TAG_BYTES)),
			decipher.final()
		]);
	} catch {
		return null;
	}
}

export const sealTotpSecret = (secret: Uint8Array, key: Buffer, userId: number): string =>
	sealBytes(secret, key, 'admin-totp', userId);

export const openTotpSecret = (sealed: string, key: Buffer, userId: number): Buffer | null =>
	openBytes(sealed, key, 'admin-totp', userId);

/** A stored secret opened with the current key, or, during a rotation, the previous one. */
export function openStoredTotpSecret(
	sealed: string,
	keys: { current: Buffer; previous?: Buffer },
	userId: number
): { secret: Buffer; reseal: boolean } | null {
	const current = openTotpSecret(sealed, keys.current, userId);
	if (current) return { secret: current, reseal: false };
	const previous = keys.previous ? openTotpSecret(sealed, keys.previous, userId) : null;
	return previous ? { secret: previous, reseal: true } : null;
}
