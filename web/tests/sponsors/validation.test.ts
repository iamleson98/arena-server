import { describe, expect, it } from 'vitest';
import type { z } from 'zod';
import {
	AMOUNT_MAX,
	checkLinkUrl,
	formatMoney,
	sponsorInputSchema,
	sponsorPatchSchema
} from '../../src/lib/server/sponsors/validation.ts';

const reason = (input: string) => {
	const checked = checkLinkUrl(input);
	return checked.ok ? 'ok' : checked.reason;
};

describe('checkLinkUrl', () => {
	it('accepts an https link, lowercases the host and drops the fragment', () => {
		expect(checkLinkUrl('https://Example.COM/path?x=1#frag')).toEqual({
			ok: true,
			href: 'https://example.com/path?x=1',
			host: 'example.com',
			displayHost: 'example.com',
			idn: false
		});
		expect(checkLinkUrl('  https://hocvui.org/  ')).toMatchObject({
			ok: true,
			host: 'hocvui.org'
		});
		expect(checkLinkUrl('https://example.com./')).toMatchObject({
			ok: true,
			host: 'example.com'
		});
		expect(checkLinkUrl('https://shop.example.co.uk')).toMatchObject({ ok: true });
	});

	it.each([
		['http://example.com', 'not_https'],
		['javascript:alert(1)', 'not_https'],
		['data:text/html,<script>alert(1)</script>', 'not_https'],
		['ftp://example.com', 'not_https'],
		['//example.com', 'not_a_url'],
		['example.com', 'not_a_url'],
		['', 'empty'],
		['   ', 'empty'],
		['https://user@example.com', 'userinfo'],
		['https://user:pass@example.com', 'userinfo'],
		['https://:pass@example.com', 'userinfo'],
		['https://127.0.0.1/', 'ip_literal'],
		['https://8.8.8.8', 'ip_literal'],
		['https://2130706433/', 'ip_literal'],
		['https://0x7f.1/', 'ip_literal'],
		['https://[::1]/', 'ip_literal'],
		['https://[2001:db8::1]/', 'ip_literal'],
		['https://localhost', 'single_label_host'],
		['https://intranet', 'single_label_host'],
		['https://foo.localhost', 'reserved_host'],
		['https://printer.local', 'reserved_host'],
		['https://a.test', 'reserved_host'],
		['https://a.internal', 'reserved_host'],
		['https://example.com:8443', 'port'],
		['https://example.com:443', 'ok'],
		['https://-bad.example.com', 'invalid_host'],
		['https://exa_mple.com', 'invalid_host'],
		['https://example.c', 'invalid_host'],
		['https://example.com\n.evil.com', 'invalid_characters'],
		['https://exa mple.com', 'invalid_characters'],
		['https://example.com/\u0000', 'invalid_characters'],
		['https://example.com/a\u2028b', 'invalid_characters']
	])('%s -> %s', (input, expected) => {
		expect(reason(input)).toBe(expected);
	});

	it('refuses an all-numeric last label (an IPv4 spelling)', () => {
		expect(reason('https://example.123')).not.toBe('ok');
	});

	it('rejects a link over 512 characters, accepts exactly 512', () => {
		const base = 'https://example.com/';
		expect(reason(base + 'a'.repeat(512 - base.length))).toBe('ok');
		expect(reason(base + 'a'.repeat(513 - base.length))).toBe('too_long');
		expect(reason(base + 'a'.repeat(5000))).toBe('too_long');
	});

	it('shows the decoded host and flags punycode, so a lookalike is visible', () => {
		expect(checkLinkUrl('https://münchen.de/')).toMatchObject({
			ok: true,
			host: 'xn--mnchen-3ya.de',
			displayHost: 'münchen.de',
			idn: true
		});
		// Cyrillic "а" in place of the Latin one.
		const lookalike = checkLinkUrl('https://аpple.com/');
		expect(lookalike).toMatchObject({ ok: true, idn: true, host: 'xn--pple-43d.com' });
		expect(lookalike.ok && lookalike.displayHost).toBe('аpple.com');
		expect(lookalike.ok && lookalike.displayHost).not.toBe('apple.com');
	});
});

const valid = { name: 'Học Vui', tier: 'title', linkUrl: 'https://hocvui.org' } as const;
const issues = (input: unknown, schema: z.ZodType = sponsorInputSchema) => {
	const result = schema.safeParse(input);
	return result.success ? [] : result.error.issues.map((i) => `${i.path.join('.')}:${i.message}`);
};

describe('sponsorInputSchema', () => {
	it('fills defaults and normalises text', () => {
		const result = sponsorInputSchema.parse({ ...valid, name: '  Học Vui  ' });
		expect(result).toMatchObject({
			name: 'Học Vui',
			blurbVi: '',
			blurbEn: '',
			startsAt: null,
			endsAt: null,
			sortOrder: 0,
			active: true,
			logo: null,
			amount: null,
			currency: 'VND',
			showAmount: false,
			linkUrl: 'https://hocvui.org/'
		});
	});

	it('checks name length (2-60), tier and blurb length (140 characters)', () => {
		expect(issues({ ...valid, name: 'A' })).toContain('name:min_2');
		expect(issues({ ...valid, name: ' A ' })).toContain('name:min_2');
		expect(issues({ ...valid, name: 'x'.repeat(61) })).toContain('name:max_60');
		expect(issues({ ...valid, name: 'x'.repeat(60) })).toEqual([]);
		expect(issues({ ...valid, tier: 'platinum' })).toHaveLength(1);
		expect(issues({ ...valid, blurbVi: 'ế'.repeat(140), blurbEn: 'x'.repeat(140) })).toEqual(
			[]
		);
		expect(issues({ ...valid, blurbVi: 'ế'.repeat(141) })).toContain('blurbVi:max_140');
		expect(issues({ ...valid, blurbEn: 'x'.repeat(141) })).toContain('blurbEn:max_140');
	});

	it('refuses control characters in text and unknown fields', () => {
		expect(issues({ ...valid, name: 'Bad\u0000Name' })).toContain('name:invalid_characters');
		expect(issues({ ...valid, blurbEn: 'line\nbreak' })).toContain(
			'blurbEn:invalid_characters'
		);
		expect(issues({ ...valid, extra: 1 })).not.toEqual([]);
	});

	it('refuses an unsafe link with the reason', () => {
		expect(issues({ ...valid, linkUrl: 'http://hocvui.org' })).toContain('linkUrl:not_https');
	});

	it('checks the active window', () => {
		const start = Date.UTC(2026, 0, 1);
		expect(issues({ ...valid, startsAt: start, endsAt: start + 1 })).toEqual([]);
		expect(issues({ ...valid, startsAt: start, endsAt: start })).toContain(
			'endsAt:window_order'
		);
		expect(issues({ ...valid, startsAt: start, endsAt: start - 1 })).toContain(
			'endsAt:window_order'
		);
		expect(issues({ ...valid, startsAt: 1_700_000_000 })).not.toEqual([]); // seconds, not ms
		expect(issues({ ...valid, endsAt: Date.UTC(2101, 0, 1) })).not.toEqual([]);
		expect(issues({ ...valid, startsAt: 1.5 })).not.toEqual([]);
		expect(issues({ ...valid, startsAt: start, endsAt: null })).toEqual([]);
	});

	it('checks the logo reference', () => {
		expect(issues({ ...valid, logo: { hash: 'a'.repeat(64), ext: 'png' } })).toEqual([]);
		for (const logo of [
			{ hash: '../x', ext: 'png' },
			{ hash: 'a'.repeat(64), ext: 'svg' },
			{ hash: 'A'.repeat(64), ext: 'png' }
		])
			expect(issues({ ...valid, logo })).not.toEqual([]);
	});

	describe('amount', () => {
		it('accepts an integer from 0 to 1e12 and a whitelisted currency', () => {
			for (const amount of [0, 1, 25_000_000, AMOUNT_MAX])
				expect(issues({ ...valid, amount, currency: 'USD' })).toEqual([]);
			for (const currency of ['VND', 'USD', 'EUR'])
				expect(issues({ ...valid, amount: 5, currency })).toEqual([]);
		});

		it.each([
			-1,
			1.5,
			AMOUNT_MAX + 1,
			Number.NaN,
			Infinity,
			'100',
			Number.MAX_SAFE_INTEGER + 1
		])('refuses amount %s', (amount) => {
			expect(issues({ ...valid, amount })).not.toEqual([]);
		});

		it('refuses a currency outside the whitelist', () => {
			for (const currency of ['JPY', 'vnd', '', 'VND '])
				expect(issues({ ...valid, amount: 1, currency })).not.toEqual([]);
		});

		it('allows showAmount only with an amount', () => {
			expect(issues({ ...valid, showAmount: true })).toContain('showAmount:amount_required');
			expect(issues({ ...valid, showAmount: true, amount: null })).toContain(
				'showAmount:amount_required'
			);
			expect(issues({ ...valid, showAmount: true, amount: 0 })).toEqual([]);
			expect(issues({ ...valid, showAmount: false })).toEqual([]);
		});
	});
});

describe('sponsorPatchSchema', () => {
	it('accepts any subset and refuses unknown fields', () => {
		expect(issues({}, sponsorPatchSchema)).toEqual([]);
		expect(issues({ name: 'New name' }, sponsorPatchSchema)).toEqual([]);
		expect(issues({ id: 'x' }, sponsorPatchSchema)).not.toEqual([]);
		expect(issues({ name: 'x' }, sponsorPatchSchema)).not.toEqual([]);
	});

	it('clears the amount with null, but not while asking to show it', () => {
		expect(issues({ amount: null }, sponsorPatchSchema)).toEqual([]);
		expect(issues({ amount: null, showAmount: false }, sponsorPatchSchema)).toEqual([]);
		expect(issues({ amount: null, showAmount: true }, sponsorPatchSchema)).toContain(
			'showAmount:amount_required'
		);
	});
});

describe('formatMoney', () => {
	it('formats VND without a minor unit in both locales', () => {
		const vi = formatMoney(1_500_000, 'VND', 'vi');
		expect(vi).toContain('1.500.000');
		expect(vi).toContain('₫');
		const en = formatMoney(1_500_000, 'VND', 'en');
		expect(en).toContain('1,500,000');
		expect(en).toContain('₫');
	});

	it('treats USD and EUR amounts as cents', () => {
		expect(formatMoney(12_345, 'USD', 'en')).toBe('$123.45');
		expect(formatMoney(12_345, 'USD', 'vi')).toContain('123,45');
		expect(formatMoney(500, 'EUR', 'en')).toBe('€5.00');
		expect(formatMoney(0, 'VND', 'en')).toContain('0');
	});
});
