import { createPublicKey, generateKeyPairSync, verify } from 'node:crypto';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
	TICKET_TTL_MS,
	signTicket,
	ticketClaims,
	type TicketClaims
} from '../../src/lib/server/ticket/claims.ts';
import { deviceHash, isDeviceId, newDeviceId } from '../../src/lib/server/ticket/device.ts';
import { pae } from '../../src/lib/server/ticket/paseto.ts';

const NOW = Date.UTC(2026, 11, 9, 2, 0, 0, 5);
/** arena's strict RFC 3339 form (PROTOCOL section 5.2). */
const RFC3339 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;

/** Verifies a v4.public token with the public key and returns its claims and footer. */
function open(token: string, publicKey: ReturnType<typeof createPublicKey>) {
	const [v, purpose, body, footer] = token.split('.');
	expect(`${v}.${purpose}.`).toBe('v4.public.');
	const raw = Buffer.from(body!, 'base64url');
	const message = raw.subarray(0, raw.length - 64);
	const foot = Buffer.from(footer!, 'base64url');
	const signed = pae([Buffer.from('v4.public.'), message, foot, Buffer.alloc(0)]);
	expect(verify(null, signed, publicKey, raw.subarray(raw.length - 64))).toBe(true);
	return {
		claims: JSON.parse(message.toString()) as TicketClaims,
		footer: JSON.parse(foot.toString()) as unknown
	};
}

describe('ticket claims', () => {
	it('sign the claims of PROTOCOL 5.2 under the kid, verifiable with the public key', () => {
		const { privateKey, publicKey } = generateKeyPairSync('ed25519');
		const claims = ticketClaims({ userId: 42, name: 'Nguyễn Văn A', device: 'dev_1-x' }, NOW);
		const { claims: read, footer } = open(
			signTicket(claims, { kid: 'portal-1', signingKey: privateKey }),
			publicKey
		);
		expect(footer).toEqual({ kid: 'portal-1' });
		expect(read).toEqual({
			sub: '42',
			name: 'Nguyễn Văn A',
			iat: '2026-12-09T02:00:00.005Z',
			exp: '2026-12-09T02:00:30.005Z',
			jti: claims.jti,
			aud: 'arena-ws',
			dh: 'dev_1-x'
		});
		expect(read).not.toHaveProperty('rh');
	});

	it('last 30 s in arena time form, with a fresh 128-bit jti each', () => {
		fc.assert(
			fc.property(fc.integer({ min: 0, max: 253_402_300_799_000 - TICKET_TTL_MS }), (now) => {
				const claims = ticketClaims({ userId: 1, name: 'a' }, now);
				expect(claims.iat).toMatch(RFC3339);
				expect(claims.exp).toMatch(RFC3339);
				expect(Date.parse(claims.exp) - Date.parse(claims.iat)).toBe(TICKET_TTL_MS);
				expect(claims.jti).toMatch(/^[0-9a-f]{32}$/);
				expect(claims).not.toHaveProperty('dh');
			})
		);
		const ids = new Set(
			Array.from({ length: 2000 }, () => ticketClaims({ userId: 1, name: 'a' }, NOW).jti)
		);
		expect(ids.size).toBe(2000);
	});

	it('carry a canonical user id from 1 to 2^53-1 and nothing else', () => {
		expect(ticketClaims({ userId: 1, name: 'a' }, NOW).sub).toBe('1');
		expect(ticketClaims({ userId: 9_007_199_254_740_991, name: 'a' }, NOW).sub).toBe(
			'9007199254740991'
		);
		for (const userId of [0, -1, 1.5, 9_007_199_254_740_992, Number.NaN]) {
			expect(() => ticketClaims({ userId, name: 'a' }, NOW)).toThrow(RangeError);
		}
	});

	it('carry only names arena accepts, in NFC', () => {
		for (const name of ['Lê Minh', 'Đặng Thị Hương', 'a_b-c.d', 'x'.repeat(20)]) {
			expect(ticketClaims({ userId: 1, name }, NOW).name).toBe(name);
		}
		const decomposed = 'Nguyễn'.normalize('NFD');
		const refused = ['', ' a', 'a ', 'a  b', 'x'.repeat(21), 'a\u200bb', 'a\u202eb', '名人'];
		for (const name of [...refused, decomposed]) {
			expect(() => ticketClaims({ userId: 1, name }, NOW)).toThrow(RangeError);
		}
	});

	it('refuse a device hash or a jti arena would refuse', () => {
		for (const device of ['', 'a b', 'x'.repeat(65), 'é']) {
			expect(() => ticketClaims({ userId: 1, name: 'a', device }, NOW)).toThrow(RangeError);
		}
		expect(() =>
			ticketClaims({ userId: 1, name: 'a' }, NOW, 'ABCDEF'.repeat(5) + 'ab')
		).toThrow(RangeError);
	});
});

describe('device hash', () => {
	it('is a stable keyed hash of the device id, 32 base64url characters', () => {
		const key = Buffer.from('k'.repeat(32));
		const id = newDeviceId();
		expect(isDeviceId(id)).toBe(true);
		expect(deviceHash(key, id)).toMatch(/^[A-Za-z0-9_-]{32}$/);
		expect(deviceHash(key, id)).toBe(deviceHash(key, id));
		expect(deviceHash(Buffer.from('j'.repeat(32)), id)).not.toBe(deviceHash(key, id));
		expect(deviceHash(key, newDeviceId())).not.toBe(deviceHash(key, id));
		// HMAC-SHA256 (RFC 4231 test case 2), base64url, first 32 characters
		expect(deviceHash(Buffer.from('Jefe'), 'what do ya want for nothing?')).toBe(
			Buffer.from('5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843', 'hex')
				.toString('base64url')
				.slice(0, 32)
		);
	});

	it('accepts only 128-bit base64url device ids', () => {
		for (const bad of [undefined, '', 'a'.repeat(21), 'a'.repeat(23), `${'a'.repeat(21)}=`]) {
			expect(isDeviceId(bad)).toBe(false);
		}
	});
});
