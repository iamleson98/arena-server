import { describe, expect, it } from 'vitest';
import {
	openSecret,
	pkceChallenge,
	randomToken,
	sealSecret,
	sha256Hex
} from '../../src/lib/server/auth/crypto.ts';

describe('PKCE', () => {
	it('derives the S256 challenge of the RFC 7636 appendix B vector', () => {
		expect(pkceChallenge('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk')).toBe(
			'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM'
		);
	});

	it('makes 256-bit URL-safe tokens that never repeat', () => {
		const tokens = new Set(Array.from({ length: 200 }, () => randomToken(32)));
		expect(tokens.size).toBe(200);
		for (const token of tokens) expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
	});
});

describe('sealed verifier', () => {
	const binder = randomToken(32);

	it('opens only with the same secret and the same row', () => {
		const sealed = sealSecret('the-verifier', binder, 'row-1');
		expect(openSecret(sealed, binder, 'row-1')).toBe('the-verifier');
		expect(openSecret(sealed, randomToken(32), 'row-1')).toBeNull();
		expect(openSecret(sealed, binder, 'row-2')).toBeNull();
		expect(sealed).not.toContain('the-verifier');
	});

	it('refuses damaged or truncated input', () => {
		const sealed = sealSecret('v', binder, 'row');
		expect(openSecret(sealed.slice(0, -4) + 'AAAA', binder, 'row')).toBeNull();
		expect(openSecret('short', binder, 'row')).toBeNull();
		expect(openSecret('', binder, 'row')).toBeNull();
	});
});

describe('sha256Hex', () => {
	it('matches a known digest', () => {
		expect(sha256Hex('abc')).toBe(
			'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'
		);
	});
});
