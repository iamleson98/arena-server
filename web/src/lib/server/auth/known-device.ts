import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { isProductionLike } from './access/settings.ts';
import type { Env } from './config.ts';
import { adminSecretKey } from './stepup/config.ts';

/**
 * Known-device cookies (OWASP "device cookies"), so that failed sign-ins from elsewhere cannot
 * lock a player out of their own browser. A successful sign-in of an account that has a password
 * (by password or by Google) leaves `<nonce>.<mac>` in this browser: 16 random bytes, and an
 * HMAC-SHA256 over the user id, the password's epoch (`password_credential.updated_at`) and the
 * nonce. A password sign-in to that same account from that browser then has limits of its own
 * (`signinDevice*`), apart from untrusted traffic; any other value (absent, malformed, forged,
 * issued to another account, or from before the password was last reset or changed) is simply
 * untrusted. Nothing is stored: the cookie proves itself. The user id is inside the MAC, not in
 * the cookie. A Google-only account gets none: the cookie only matters for password sign-in.
 *
 * The MAC key is derived from `ADMIN_SECRET_KEY` (always set in production) under its own label;
 * rotating that key turns every device untrusted until its next sign-in, nothing worse. A dev
 * process without the key uses a random key of its own.
 */

export const KNOWN_DEVICE_MAX_AGE_SECONDS = 365 * 86_400;
const NONCE_BYTES = 16;
const COOKIE = /^([A-Za-z0-9_-]{22})\.([A-Za-z0-9_-]{43})$/;
const PROCESS_KEY = randomBytes(32);

/** The MAC key of known-device cookies; throws `AuthConfigError` for a malformed secret. */
export function knownDeviceKey(env: Env = process.env): Buffer {
	if (!env.ADMIN_SECRET_KEY?.trim() && !isProductionLike(env)) return PROCESS_KEY;
	return createHmac('sha256', adminSecretKey(env)).update('known-device-cookie/v1').digest();
}

/** The account a cookie belongs to: its user id and its password's epoch. */
export type DeviceAccount = { userId: number; passwordUpdatedAt: number };

const mac = (key: Buffer, account: DeviceAccount, nonce: string): Buffer =>
	createHmac('sha256', key)
		.update(`${account.userId}.${account.passwordUpdatedAt}.${nonce}`)
		.digest();

/** A new cookie value for a browser that just signed in to `account`. */
export function issueKnownDevice(key: Buffer, account: DeviceAccount): string {
	const nonce = randomBytes(NONCE_BYTES).toString('base64url');
	return `${nonce}.${mac(key, account, nonce).toString('base64url')}`;
}

/**
 * The nonce of a cookie issued to `account` under its current password (the device's identity
 * for the limits), or `null` for anything else. The MAC is compared in constant time.
 */
export function knownDeviceOf(
	key: Buffer,
	value: string | null | undefined,
	account: DeviceAccount | null
): string | null {
	if (!value || account === null) return null;
	const match = COOKIE.exec(value);
	if (!match) return null;
	const expected = mac(key, account, match[1]);
	const given = Buffer.from(match[2], 'base64url');
	return given.length === expected.length && timingSafeEqual(given, expected) ? match[1] : null;
}
