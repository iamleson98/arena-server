import { describe, expect, it } from 'vitest';
import { AuthConfigError } from '../../src/lib/server/auth/config.ts';
import { base32Decode, base32Encode } from '../../src/lib/server/auth/stepup/base32.ts';
import {
	adminSecretKey,
	adminSecretKeys,
	stepUpMs
} from '../../src/lib/server/auth/stepup/config.ts';
import {
	openBytes,
	openTotpSecret,
	sealBytes,
	sealTotpSecret
} from '../../src/lib/server/auth/stepup/secret-box.ts';
import { hotp, matchTotp, otpauthUri, stepAt } from '../../src/lib/server/auth/stepup/totp.ts';
import { ADMIN_KEY } from './harness.ts';
import { KEY, SECRET, T0, codeAt } from './stepup-fixture.ts';

describe('RFC 6238 (SHA-1)', () => {
	// Appendix B of the RFC: the 8-digit codes of the ASCII secret "12345678901234567890"
	it.each([
		[59, '94287082'],
		[1_111_111_109, '07081804'],
		[1_111_111_111, '14050471'],
		[1_234_567_890, '89005924'],
		[2_000_000_000, '69279037'],
		[20_000_000_000, '65353130']
	])('matches the published vector at t=%i', (seconds, expected) => {
		expect(hotp(SECRET, Math.floor(seconds / 30), 8)).toBe(expected);
		// the 6-digit code is the last six digits of the 8-digit one
		expect(hotp(SECRET, Math.floor(seconds / 30))).toBe(expected.slice(2));
	});

	it('matches the RFC 4226 HOTP vectors', () => {
		const vectors = ['755224', '287082', '359152', '969429', '338314', '254676'];
		vectors.forEach((code, counter) => expect(hotp(SECRET, counter)).toBe(code));
	});

	it('counts 30 second steps from the epoch', () => {
		expect(stepAt(0)).toBe(0);
		expect(stepAt(29_999)).toBe(0);
		expect(stepAt(30_000)).toBe(1);
	});
});

describe('matchTotp', () => {
	const now = T0 + 15_000; // the middle of a step
	const step = stepAt(now);
	const at = (delta: number) => hotp(SECRET, step + delta);

	it('accepts the current step and one step either side, and says which', () => {
		expect(matchTotp(SECRET, at(0), now, 0)).toBe(step);
		expect(matchTotp(SECRET, at(-1), now, 0)).toBe(step - 1);
		expect(matchTotp(SECRET, at(1), now, 0)).toBe(step + 1);
	});

	it('rejects two steps away', () => {
		expect(matchTotp(SECRET, at(-2), now, 0)).toBeNull();
		expect(matchTotp(SECRET, at(2), now, 0)).toBeNull();
	});

	it('moves the window with the clock, exactly at the step boundary', () => {
		const boundary = (step + 1) * 30_000;
		expect(matchTotp(SECRET, at(-1), boundary - 1, 0)).toBe(step - 1);
		expect(matchTotp(SECRET, at(-1), boundary, 0)).toBeNull();
		expect(matchTotp(SECRET, at(0), boundary, 0)).toBe(step);
	});

	it('never accepts a step that is not after the last accepted one (replay)', () => {
		expect(matchTotp(SECRET, at(0), now, step)).toBeNull();
		expect(matchTotp(SECRET, at(-1), now, step)).toBeNull();
		expect(matchTotp(SECRET, at(1), now, step)).toBe(step + 1);
		expect(matchTotp(SECRET, at(1), now, step + 1)).toBeNull();
	});

	it.each(['', '12345', '1234567', '12 456', 'abcdef', '１２３４５６', ' 123456'])(
		'rejects the malformed code %j without comparing anything',
		(code) => {
			expect(matchTotp(SECRET, code, now, 0)).toBeNull();
		}
	);

	it('rejects a code made with another secret', () => {
		const other = Buffer.from('another-secret-of-20');
		expect(matchTotp(SECRET, hotp(other, step), now, 0)).toBeNull();
		expect(codeAt(now)).toBe(at(0));
	});
});

describe('base32 and the otpauth URI', () => {
	it('round-trips and matches the RFC 4648 vectors', () => {
		expect(base32Encode(Buffer.from('foobar'))).toBe('MZXW6YTBOI');
		expect(base32Decode('MZXW6YTBOI')?.toString()).toBe('foobar');
		expect(base32Decode('mzxw6ytboi======')?.toString()).toBe('foobar');
		const secret = Buffer.from(Array.from({ length: 20 }, (_, i) => i * 13));
		expect(base32Encode(secret)).toHaveLength(32);
		expect(base32Decode(base32Encode(secret))?.equals(secret)).toBe(true);
	});

	it('refuses characters outside the alphabet', () => {
		expect(base32Decode('MZXW6YT1')).toBeNull();
		expect(base32Decode('MZXW 6YT')).toBeNull();
	});

	it('builds an otpauth URI with every parameter an authenticator needs', () => {
		const uri = new URL(
			otpauthUri({ secretBase32: 'MZXW6YTBOI', account: 'boss', issuer: 'Chess Arena' })
		);
		expect(uri.protocol).toBe('otpauth:');
		expect(uri.host).toBe('totp');
		expect(decodeURIComponent(uri.pathname)).toBe('/Chess Arena:boss');
		expect(Object.fromEntries(uri.searchParams)).toEqual({
			secret: 'MZXW6YTBOI',
			issuer: 'Chess Arena',
			algorithm: 'SHA1',
			digits: '6',
			period: '30'
		});
	});
});

describe('sealed secrets', () => {
	it('opens only with the same key, account and context', () => {
		const sealed = sealTotpSecret(SECRET, KEY, 'boss');
		expect(openTotpSecret(sealed, KEY, 'boss')?.equals(SECRET)).toBe(true);
		expect(openTotpSecret(sealed, KEY, 'other')).toBeNull();
		expect(openTotpSecret(sealed, Buffer.alloc(32, 8), 'boss')).toBeNull();
		// a secret sealed for another purpose is not a TOTP secret
		const blob = sealBytes(SECRET, KEY, 'admin-enrol', 'boss');
		expect(openTotpSecret(blob, KEY, 'boss')).toBeNull();
		expect(openBytes(blob, KEY, 'admin-enrol', 'boss')?.equals(SECRET)).toBe(true);
	});

	it('uses a fresh IV every time and carries a version byte', () => {
		const a = sealTotpSecret(SECRET, KEY, 'boss');
		expect(a).not.toBe(sealTotpSecret(SECRET, KEY, 'boss'));
		expect(Buffer.from(a, 'base64url')[0]).toBe(1);
		expect(a).not.toContain(SECRET.toString('base64url'));
	});

	it('rejects damage, truncation and an unknown version', () => {
		const raw = Buffer.from(sealTotpSecret(SECRET, KEY, 'boss'), 'base64url');
		for (const index of [1, 14, raw.length - 1]) {
			const damaged = Buffer.from(raw);
			damaged[index] ^= 1;
			expect(openTotpSecret(damaged.toString('base64url'), KEY, 'boss')).toBeNull();
		}
		const future = Buffer.from(raw);
		future[0] = 2;
		expect(openTotpSecret(future.toString('base64url'), KEY, 'boss')).toBeNull();
		expect(openTotpSecret(raw.subarray(0, 20).toString('base64url'), KEY, 'boss')).toBeNull();
		expect(openTotpSecret('', KEY, 'boss')).toBeNull();
	});
});

describe('admin step-up settings', () => {
	it('reads ADMIN_SECRET_KEY strictly and never echoes it', () => {
		expect(adminSecretKey({ ADMIN_SECRET_KEY: ADMIN_KEY }).equals(Buffer.alloc(32, 7))).toBe(
			true
		);
		for (const bad of [
			undefined,
			'',
			'short',
			Buffer.alloc(31, 7).toString('base64'),
			Buffer.alloc(33, 7).toString('base64'),
			`${ADMIN_KEY}\u0000`,
			Buffer.alloc(32, 7).toString('base64url') + 'x'
		]) {
			expect(() => adminSecretKey({ ADMIN_SECRET_KEY: bad })).toThrow(AuthConfigError);
		}
		try {
			adminSecretKey({ ADMIN_SECRET_KEY: 'secret-looking-value' });
		} catch (error) {
			expect(String(error)).not.toContain('secret-looking-value');
		}
	});

	it('refuses the organizer token key as the admin key', () => {
		expect(() =>
			adminSecretKey({ ADMIN_SECRET_KEY: ADMIN_KEY, ORGANIZER_TOKEN_KEY: ADMIN_KEY })
		).toThrow(/differ/);
		expect(
			adminSecretKey({
				ADMIN_SECRET_KEY: ADMIN_KEY,
				ORGANIZER_TOKEN_KEY: Buffer.alloc(32, 9).toString('base64')
			})
		).toHaveLength(32);
	});

	it('defaults the step-up to 5 minutes and refuses anything longer', () => {
		expect(stepUpMs({})).toBe(300_000);
		expect(stepUpMs({ ADMIN_STEPUP_MINUTES: ' 5 ' })).toBe(300_000);
		expect(stepUpMs({ ADMIN_STEPUP_MINUTES: '1' })).toBe(60_000);
		for (const bad of ['0', '6', '10', '60', '-1', '1.5', 'ten', '1e1']) {
			expect(() => stepUpMs({ ADMIN_STEPUP_MINUTES: bad }), bad).toThrow(AuthConfigError);
		}
	});

	it('reads ADMIN_SECRET_KEY_PREVIOUS for a rotation and refuses a bad or repeated one', () => {
		const old = Buffer.alloc(32, 5).toString('base64');
		expect(adminSecretKeys({ ADMIN_SECRET_KEY: ADMIN_KEY })).toEqual({
			current: Buffer.alloc(32, 7)
		});
		expect(
			adminSecretKeys({ ADMIN_SECRET_KEY: ADMIN_KEY, ADMIN_SECRET_KEY_PREVIOUS: ' ' })
		).toEqual({
			current: Buffer.alloc(32, 7)
		});
		expect(
			adminSecretKeys({ ADMIN_SECRET_KEY: ADMIN_KEY, ADMIN_SECRET_KEY_PREVIOUS: old })
		).toEqual({ current: Buffer.alloc(32, 7), previous: Buffer.alloc(32, 5) });
		for (const previous of ['short', ADMIN_KEY]) {
			expect(() =>
				adminSecretKeys({
					ADMIN_SECRET_KEY: ADMIN_KEY,
					ADMIN_SECRET_KEY_PREVIOUS: previous
				})
			).toThrow(/ADMIN_SECRET_KEY_PREVIOUS/);
		}
		expect(() =>
			adminSecretKeys({
				ADMIN_SECRET_KEY: ADMIN_KEY,
				ADMIN_SECRET_KEY_PREVIOUS: old,
				ORGANIZER_TOKEN_KEY: old
			})
		).toThrow(/ORGANIZER_TOKEN_KEY/);
	});
});
