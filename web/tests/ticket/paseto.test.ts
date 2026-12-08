import { describe, expect, it } from 'vitest';
import { parseSigningKey } from '../../src/lib/server/ticket/keys.ts';
import { pae, signV4Public } from '../../src/lib/server/ticket/paseto.ts';

// The official PASETO v4.public vectors (paseto-standard/test-vectors, v4.json): Ed25519 is
// deterministic, so signing the same payload, footer and implicit assertion gives the same token.
const SECRET_HEX =
	'b4cbfb43df4ce210727d953e4a713307fa19bb7d9f85041438d9e11b942a37741eb9dbbbbc047c03fd70604e0071f0987e16b28b757225c11f00415d0e20b1a2';
const SECRET_PEM =
	'-----BEGIN PRIVATE KEY-----\nMC4CAQAwBQYDK2VwBCIEILTL+0PfTOIQcn2VPkpxMwf6Gbt9n4UEFDjZ4RuUKjd0\n-----END PRIVATE KEY-----';
const PAYLOAD = '{"data":"this is a signed message","exp":"2022-01-01T00:00:00+00:00"}';
const FOOTER = '{"kid":"zVhMiPBP9fRf2snEcT7gFTioeA9COcNy9DfgL1W60haN"}';

const VECTORS = [
	{
		name: '4-S-1',
		footer: '',
		implicit: '',
		token: 'v4.public.eyJkYXRhIjoidGhpcyBpcyBhIHNpZ25lZCBtZXNzYWdlIiwiZXhwIjoiMjAyMi0wMS0wMVQwMDowMDowMCswMDowMCJ9bg_XBBzds8lTZShVlwwKSgeKpLT3yukTw6JUz3W4h_ExsQV-P0V54zemZDcAxFaSeef1QlXEFtkqxT1ciiQEDA'
	},
	{
		name: '4-S-2',
		footer: FOOTER,
		implicit: '',
		token: 'v4.public.eyJkYXRhIjoidGhpcyBpcyBhIHNpZ25lZCBtZXNzYWdlIiwiZXhwIjoiMjAyMi0wMS0wMVQwMDowMDowMCswMDowMCJ9v3Jt8mx_TdM2ceTGoqwrh4yDFn0XsHvvV_D0DtwQxVrJEBMl0F2caAdgnpKlt4p7xBnx1HcO-SPo8FPp214HDw.eyJraWQiOiJ6VmhNaVBCUDlmUmYyc25FY1Q3Z0ZUaW9lQTlDT2NOeTlEZmdMMVc2MGhhTiJ9'
	},
	{
		name: '4-S-3',
		footer: FOOTER,
		implicit: '{"test-vector":"4-S-3"}',
		token: 'v4.public.eyJkYXRhIjoidGhpcyBpcyBhIHNpZ25lZCBtZXNzYWdlIiwiZXhwIjoiMjAyMi0wMS0wMVQwMDowMDowMCswMDowMCJ9NPWciuD3d0o5eXJXG5pJy-DiVEoyPYWs1YSTwWHNJq6DZD3je5gf-0M4JR9ipdUSJbIovzmBECeaWmaqcaP0DQ.eyJraWQiOiJ6VmhNaVBCUDlmUmYyc25FY1Q3Z0ZUaW9lQTlDT2NOeTlEZmdMMVc2MGhhTiJ9'
	}
] as const;

describe('PASETO v4.public signer', () => {
	it('encodes PAE as the spec examples', () => {
		expect(pae([]).toString('hex')).toBe('0000000000000000');
		expect(pae([Buffer.alloc(0)]).toString('hex')).toBe('01000000000000000000000000000000');
		expect(pae([Buffer.from('test')]).toString('hex')).toBe(
			'0100000000000000040000000000000074657374'
		);
	});

	it.each(VECTORS)('reproduces the official vector $name', ({ footer, implicit, token }) => {
		for (const key of [parseSigningKey(SECRET_HEX), parseSigningKey(SECRET_PEM)]) {
			expect(signV4Public(PAYLOAD, key, footer, implicit)).toBe(token);
		}
	});
});
