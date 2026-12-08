import { describe, expect, it } from 'vitest';
import { AuthConfigError } from '../../src/lib/server/auth/config.ts';
import {
	issueKnownDevice,
	knownDeviceKey,
	knownDeviceOf
} from '../../src/lib/server/auth/known-device.ts';
import { ADMIN_KEY } from './harness.ts';

const PROD = { NODE_ENV: 'production', ORIGIN: 'https://chess.example.org' };

const account = (userId: number, passwordUpdatedAt = 1000) => ({ userId, passwordUpdatedAt });

describe('known-device cookies', () => {
	it('proves the account and password it was issued under, and nothing else', () => {
		const key = knownDeviceKey({ ...PROD, ADMIN_SECRET_KEY: ADMIN_KEY });
		const value = issueKnownDevice(key, account(42));
		expect(value).toMatch(/^[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}$/);
		const nonce = knownDeviceOf(key, value, account(42));
		expect(nonce).toBe(value.split('.')[0]);
		// another account, a missing account, a tampered MAC or nonce, garbage
		expect(knownDeviceOf(key, value, account(43))).toBeNull();
		expect(knownDeviceOf(key, value, null)).toBeNull();
		const [head, mac] = value.split('.');
		const flip = (text: string) => (text[0] === 'A' ? 'B' : 'A') + text.slice(1);
		expect(knownDeviceOf(key, `${head}.${flip(mac)}`, account(42))).toBeNull();
		expect(knownDeviceOf(key, `${flip(head)}.${mac}`, account(42))).toBeNull();
		for (const bad of [undefined, null, '', 'x', `${head}.${mac}.x`, `${head}${mac}`]) {
			expect(knownDeviceOf(key, bad, account(42))).toBeNull();
		}
		// the password was reset or changed since: the cookie no longer proves anything
		expect(knownDeviceOf(key, value, account(42, 2000))).toBeNull();
		// a fresh nonce on every issue
		expect(issueKnownDevice(key, account(42))).not.toBe(value);
	});

	it('derives a stable key from ADMIN_SECRET_KEY, its own per key, and needs it in production', () => {
		const env = { ...PROD, ADMIN_SECRET_KEY: ADMIN_KEY };
		const value = issueKnownDevice(knownDeviceKey(env), account(7));
		// a restart derives the same key: the cookie still proves the device
		expect(knownDeviceOf(knownDeviceKey(env), value, account(7))).not.toBeNull();
		const rotated = { ...PROD, ADMIN_SECRET_KEY: Buffer.alloc(32, 9).toString('base64') };
		expect(knownDeviceOf(knownDeviceKey(rotated), value, account(7))).toBeNull();
		// never the raw admin key
		expect(knownDeviceKey(env).equals(Buffer.from(ADMIN_KEY, 'base64'))).toBe(false);
		expect(() => knownDeviceKey(PROD)).toThrow(AuthConfigError);
		// a dev process without the key gets a random one of its own
		expect(knownDeviceKey({ ORIGIN: 'http://localhost:5173' })).toHaveLength(32);
	});
});
