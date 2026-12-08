// The device of a ticket (`dh`, PROTOCOL section 5.2, D-60): a random id in an HttpOnly cookie,
// set with the first ticket, and only its keyed hash travels to arena. Rated pools never pair two
// seeks with the same `dh`, so two accounts of one browser cannot farm points from each other.
import { createHmac, randomBytes } from 'node:crypto';

/** The browser keeps its device id for 400 days, the longest a browser keeps any cookie. */
export const DEVICE_COOKIE_MAX_AGE_SECONDS = 400 * 86_400;
/** 128 random bits, base64url. */
const DEVICE_ID = /^[A-Za-z0-9_-]{22}$/;

/** `__Host-` with Secure cookies; the plain name on an insecure dev server. */
export const deviceCookieName = (secureCookies: boolean): string =>
	secureCookies ? '__Host-dev_id' : 'dev_id';

export const newDeviceId = (): string => randomBytes(16).toString('base64url');

export const isDeviceId = (value: string | undefined): value is string =>
	value !== undefined && DEVICE_ID.test(value);

/** The ticket's `dh`: HMAC-SHA256 of the device id, 32 base64url characters (192 bits). */
export const deviceHash = (key: Buffer, deviceId: string): string =>
	createHmac('sha256', key).update(deviceId).digest('base64url').slice(0, 32);
