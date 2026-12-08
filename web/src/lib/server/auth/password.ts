import { randomBytes, scrypt, timingSafeEqual, type ScryptOptions } from 'node:crypto';
import { PASSWORD_MAX_CHARS, PASSWORD_MIN_CHARS } from '../../schemas/auth.ts';
import { COMMON_PASSWORDS } from './common-passwords.ts';

export { PASSWORD_MAX_CHARS, PASSWORD_MIN_CHARS };

/**
 * Password hashing: scrypt from `node:crypto` (RFC 7914). The parameters are stored with every
 * hash (`scrypt$N$r$p$salt$key`, base64url), so they can be raised later: `needsRehash` says when
 * a stored hash is weaker than `CURRENT` and the next successful sign-in rewrites it.
 */
export type ScryptParams = { N: number; r: number; p: number; saltBytes: number; keyBytes: number };

export const CURRENT: ScryptParams = { N: 2 ** 15, r: 8, p: 1, saltBytes: 16, keyBytes: 64 };

// scrypt needs 128 * N * r bytes; Node's default ceiling (32 MiB) is exactly N = 2^15, r = 8.
const maxmemFor = (N: number, r: number): number => 256 * N * r;
// A stored hash may raise the cost, never beyond what one sign-in can afford.
const LIMITS = { N: 2 ** 20, r: 16, p: 4, saltBytes: 64, keyBytes: 128 };

function derive(password: string, salt: Buffer, params: ScryptParams): Promise<Buffer> {
	const options: ScryptOptions = {
		N: params.N,
		r: params.r,
		p: params.p,
		maxmem: maxmemFor(params.N, params.r)
	};
	return new Promise((resolve, reject) =>
		scrypt(password.normalize('NFC'), salt, params.keyBytes, options, (error, key) =>
			error ? reject(error) : resolve(key)
		)
	);
}

/** Hashes a password with the current parameters and a fresh 16-byte salt. */
export async function hashPassword(
	password: string,
	params: ScryptParams = CURRENT
): Promise<string> {
	const salt = randomBytes(params.saltBytes);
	const key = await derive(password, salt, params);
	return [
		'scrypt',
		params.N,
		params.r,
		params.p,
		salt.toString('base64url'),
		key.toString('base64url')
	].join('$');
}

type Parsed = { params: ScryptParams; salt: Buffer; key: Buffer };

const positive = (raw: string | undefined, max: number): number | null => {
	if (raw === undefined || !/^[1-9]\d{0,9}$/.test(raw)) return null;
	const value = Number(raw);
	return value <= max ? value : null;
};

/** Reads a stored hash; `null` for anything malformed or beyond the allowed cost. */
export function parseHash(stored: string): Parsed | null {
	const parts = stored.split('$');
	if (parts.length !== 6 || parts[0] !== 'scrypt') return null;
	const N = positive(parts[1], LIMITS.N);
	const r = positive(parts[2], LIMITS.r);
	const p = positive(parts[3], LIMITS.p);
	if (N === null || r === null || p === null || (N & (N - 1)) !== 0 || N < 2) return null;
	const salt = Buffer.from(parts[4]!, 'base64url');
	const key = Buffer.from(parts[5]!, 'base64url');
	if (salt.length < 16 || salt.length > LIMITS.saltBytes) return null;
	if (key.length < 32 || key.length > LIMITS.keyBytes) return null;
	return { params: { N, r, p, saltBytes: salt.length, keyBytes: key.length }, salt, key };
}

/** Constant-time check of a password against a stored hash; a malformed hash never matches. */
export async function verifyPassword(password: string, stored: string): Promise<boolean> {
	const parsed = parseHash(stored);
	if (parsed === null) return false;
	const key = await derive(password, parsed.salt, parsed.params);
	return key.length === parsed.key.length && timingSafeEqual(key, parsed.key);
}

/** True when the stored hash is weaker than `CURRENT` (or unreadable). */
export function needsRehash(stored: string, current: ScryptParams = CURRENT): boolean {
	const parsed = parseHash(stored);
	if (parsed === null) return true;
	const { params } = parsed;
	return (
		params.N < current.N ||
		params.r < current.r ||
		params.p < current.p ||
		params.saltBytes < current.saltBytes ||
		params.keyBytes < current.keyBytes
	);
}

let dummy: Promise<string> | undefined;

/**
 * Spends the same scrypt work as a real check against nothing, so a sign-in for an unknown
 * email takes as long as one for a known email with a wrong password.
 */
export async function burnPasswordCheck(password: string): Promise<void> {
	dummy ??= hashPassword('a dummy password nobody can sign in with');
	await verifyPassword(password, await dummy);
}

export type PasswordProblem = 'too_short' | 'too_long' | 'common' | 'contains_identity';

/**
 * The password rules: 10 to 128 characters (code points, after NFC), not on the bundled list of
 * common passwords, and not containing the email's local part or the display name.
 */
export function passwordProblem(
	password: string,
	context: { email?: string | null; displayName?: string | null } = {}
): PasswordProblem | null {
	const normal = password.normalize('NFC');
	const length = [...normal].length;
	if (length < PASSWORD_MIN_CHARS) return 'too_short';
	if (length > PASSWORD_MAX_CHARS) return 'too_long';
	const folded = normal.toLowerCase();
	if (COMMON_PASSWORDS.has(folded)) return 'common';
	const local = context.email?.split('@')[0]?.toLowerCase() ?? '';
	const name = context.displayName?.normalize('NFC').toLowerCase() ?? '';
	if (
		(local.length >= 4 && folded.includes(local)) ||
		(name.length >= 4 && folded.includes(name))
	) {
		return 'contains_identity';
	}
	return null;
}
