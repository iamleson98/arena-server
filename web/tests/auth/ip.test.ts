import { describe, expect, it } from 'vitest';
import { addressKey, clientKey, truncateUserAgent } from '../../src/lib/server/auth/ip.ts';

const at = (address: string | null) => ({
	getClientAddress: () => {
		if (address === null) throw new Error('no address');
		return address;
	}
});

describe('addressKey', () => {
	it('keeps an IPv4 address whole', () => {
		expect(addressKey('203.0.113.7')).toBe('v4:203.0.113.7');
		expect(addressKey('203.0.113.8')).not.toBe(addressKey('203.0.113.7'));
	});

	it('limits an IPv6 client as its /64', () => {
		const a = addressKey('2001:db8:1:2:aaaa:bbbb:cccc:dddd');
		expect(a).toBe('v6:2001:0db8:0001:0002');
		expect(addressKey('2001:DB8:1:2::1')).toBe(a);
		expect(addressKey('[2001:db8:1:2:ffff::]')).toBe(a);
		expect(addressKey('2001:db8:1:3::1')).not.toBe(a);
		expect(addressKey('::1')).toBe('v6:0000:0000:0000:0000');
		expect(addressKey('fe80::1%eth0')).toBe('v6:fe80:0000:0000:0000');
		expect(addressKey('64:ff9b::192.0.2.33')).toBe('v6:0064:ff9b:0000:0000');
	});

	it('treats an IPv4-mapped IPv6 address as IPv4', () => {
		expect(addressKey('::ffff:203.0.113.7')).toBe('v4:203.0.113.7');
	});

	it.each(['', 'unknown', '999.1.1.1', '2001:db8::zz', '1.2.3', 'localhost'])(
		'rejects %j',
		(value) => expect(addressKey(value)).toBeNull()
	);
});

describe('clientKey', () => {
	it('is a keyed hash that never contains the address and groups an IPv6 /64', () => {
		const key = clientKey(at('203.0.113.7'), true);
		expect(key).toMatch(/^[0-9a-f]{32}$/);
		expect(clientKey(at('203.0.113.7'), true)).toBe(key);
		expect(clientKey(at('203.0.113.8'), true)).not.toBe(key);
		expect(clientKey(at('2001:db8:1:2::1'), true)).toBe(
			clientKey(at('2001:db8:1:2::ffff'), true)
		);
		expect(clientKey(at('2001:db8:1:2::1'), true)).not.toBe(
			clientKey(at('2001:db8:1:3::1'), true)
		);
	});

	it('refuses an unknown address in production and tolerates it in development', () => {
		for (const unknown of [null, '', 'not-an-ip']) {
			expect(clientKey(at(unknown), true)).toBeNull();
			expect(clientKey(at(unknown), false)).toBe('dev-unknown');
		}
	});
});

describe('truncateUserAgent', () => {
	it('truncates and strips control characters', () => {
		expect(truncateUserAgent('x'.repeat(500))).toHaveLength(200);
		expect(truncateUserAgent('a\r\nb\u0000c')).toBe('abc');
		expect(truncateUserAgent(null)).toBeNull();
	});
});
