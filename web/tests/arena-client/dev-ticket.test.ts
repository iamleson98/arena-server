import { createPublicKey, generateKeyPairSync, verify } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
	isTicketUserId,
	issueTicket,
	pae,
	TICKET_TTL_MS
} from '../../src/routes/api/dev/ticket/paseto.ts';

describe('dev ticket signer (PASETO v4.public)', () => {
	it('encodes PAE as the spec example', () => {
		// PASETO spec: PAE(['test']) = count 1, length 4, "test"
		expect(pae([Buffer.from('test')]).toString('hex')).toBe(
			'0100000000000000040000000000000074657374'
		);
		expect(pae([]).toString('hex')).toBe('0000000000000000');
	});

	it('signs claims and footer that verify with the public key', () => {
		const { privateKey, publicKey } = generateKeyPairSync('ed25519');
		const now = Date.UTC(2026, 11, 9, 2, 0, 0);
		const token = issueTicket(privateKey, 'portal-dev', '42', 'Dev 42', now);
		const [v, purpose, body, footer] = token.split('.');
		expect(`${v}.${purpose}`).toBe('v4.public');
		const raw = Buffer.from(body!, 'base64url');
		const message = raw.subarray(0, raw.length - 64);
		const signature = raw.subarray(raw.length - 64);
		const foot = Buffer.from(footer!, 'base64url');
		const signed = pae([Buffer.from('v4.public.'), message, foot, Buffer.alloc(0)]);
		expect(
			verify(
				null,
				signed,
				createPublicKey(publicKey.export({ format: 'pem', type: 'spki' })),
				signature
			)
		).toBe(true);
		expect(JSON.parse(foot.toString())).toEqual({ kid: 'portal-dev' });
		const claims = JSON.parse(message.toString());
		expect(claims).toMatchObject({ sub: '42', name: 'Dev 42', aud: 'arena-ws' });
		expect(claims.jti).toMatch(/^[0-9a-f]{32}$/);
		expect(Date.parse(claims.exp) - Date.parse(claims.iat)).toBe(TICKET_TTL_MS);
	});

	it('accepts canonical user ids only', () => {
		expect(isTicketUserId('1')).toBe(true);
		expect(isTicketUserId('9007199254740991')).toBe(true);
		expect(isTicketUserId('9007199254740992')).toBe(false);
		expect(isTicketUserId('0')).toBe(false);
		expect(isTicketUserId('012')).toBe(false);
		expect(isTicketUserId('-1')).toBe(false);
	});
});
