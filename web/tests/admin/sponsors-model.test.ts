import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
	clickRate,
	moveId,
	previewSponsors,
	sameOrder,
	statusView
} from '../../src/lib/features/admin/sponsors/model.ts';
import {
	hostToUnicode,
	previewLink,
	punycodeDecode
} from '../../src/lib/features/admin/sponsors/punycode.ts';
import {
	amountToInput,
	parseAmountInput,
	sponsorFormSchema
} from '../../src/lib/schemas/admin-sponsors.ts';
import { checkLinkUrl } from '../../src/lib/server/sponsors/validation.ts';

const messages = {
	name: 'name',
	link: 'link',
	blurb: 'blurb',
	amount: 'amount',
	amountRequired: 'amountRequired',
	window: 'window',
	windowOrder: 'windowOrder'
};
const valid = {
	name: 'Học Vui',
	tier: 'gold' as const,
	linkUrl: 'https://hocvui.vn',
	blurbVi: '',
	blurbEn: '',
	amount: '',
	currency: 'VND' as const,
	showAmount: false,
	active: true,
	startsAt: '',
	endsAt: ''
};
const issues = (input: unknown): Record<string, string> => {
	const result = sponsorFormSchema(messages).safeParse(input);
	if (result.success) return {};
	return Object.fromEntries(result.error.issues.map((i) => [i.path.join('.'), i.message]));
};

describe('money amounts', () => {
	it('reads VND as whole units and USD/EUR with two decimals', () => {
		expect(parseAmountInput('', 'VND')).toEqual({ ok: true, minor: null });
		expect(parseAmountInput(' 1 500 000 ', 'VND')).toEqual({ ok: true, minor: 1_500_000 });
		expect(parseAmountInput('1500.5', 'USD')).toEqual({ ok: true, minor: 150_050 });
		expect(parseAmountInput('1500,50', 'EUR')).toEqual({ ok: true, minor: 150_050 });
		expect(parseAmountInput('0.07', 'USD')).toEqual({ ok: true, minor: 7 });
	});

	it('refuses decimals for VND, a third decimal, text and absurd sums', () => {
		for (const [text, currency] of [
			['1.5', 'VND'],
			['1.234', 'USD'],
			['-5', 'USD'],
			['abc', 'VND'],
			['1e9', 'VND'],
			['99999999999999', 'VND']
		] as const)
			expect(parseAmountInput(text, currency), `${text} ${currency}`).toEqual({ ok: false });
	});

	it('round-trips what the field shows', () => {
		fc.assert(
			fc.property(
				fc.integer({ min: 0, max: 1_000_000_000_000 }),
				fc.constantFrom('VND', 'USD', 'EUR' as const),
				(minor, currency) => {
					expect(parseAmountInput(amountToInput(minor, currency), currency)).toEqual({
						ok: true,
						minor
					});
				}
			)
		);
		expect(amountToInput(null, 'USD')).toBe('');
	});
});

describe('the sponsor form schema', () => {
	it('accepts a full valid form', () => {
		expect(issues(valid)).toEqual({});
		expect(issues({ ...valid, amount: '2500.00', currency: 'USD', showAmount: true })).toEqual(
			{}
		);
	});

	it('only lets the amount be shown when one is set', () => {
		expect(issues({ ...valid, showAmount: true })).toEqual({ showAmount: 'amountRequired' });
		expect(issues({ ...valid, amount: 'x', showAmount: false }).amount).toBe('amount');
	});

	it('checks the link, the name, the blurbs and the window', () => {
		expect(issues({ ...valid, linkUrl: 'http://example.com' }).linkUrl).toBe('link');
		expect(issues({ ...valid, name: 'x' }).name).toBe('name');
		expect(issues({ ...valid, blurbVi: 'a'.repeat(141) }).blurbVi).toBe('blurb');
		expect(
			issues({ ...valid, startsAt: '2026-11-18T10:00', endsAt: '2026-11-18T09:00' }).endsAt
		).toBe('windowOrder');
		expect(issues({ ...valid, startsAt: 'tomorrow' }).startsAt).toBe('window');
		expect(issues({ ...valid, startsAt: undefined, endsAt: undefined })).toEqual({});
	});
});

describe('punycode and the link preview', () => {
	it('decodes the RFC 3492 labels', () => {
		expect(punycodeDecode('bcher-kva')).toBe('bücher');
		expect(punycodeDecode('mnchen-3ya')).toBe('münchen');
		expect(punycodeDecode('-> $1.00 <--')).toBe('-> $1.00 <-');
		expect(punycodeDecode('!!')).toBeNull();
		expect(hostToUnicode('xn--bcher-kva.example.com')).toBe('bücher.example.com');
		expect(hostToUnicode('plain.example.com')).toBe('plain.example.com');
		expect(hostToUnicode('xn--zz!.example')).toBe('xn--zz!.example');
	});

	it('agrees with the server for an IDN link', () => {
		const text = 'https://BÜCHER.example.com/path';
		const server = checkLinkUrl(text);
		const client = previewLink(text);
		expect(server.ok && client.ok).toBe(true);
		if (server.ok && client.ok) {
			expect(client.host).toBe(server.host);
			expect(client.displayHost).toBe(server.displayHost);
			expect(client.idn).toBe(server.idn);
		}
	});

	it('previews only an https URL', () => {
		expect(previewLink('https://hocvui.vn')).toEqual({
			ok: true,
			host: 'hocvui.vn',
			displayHost: 'hocvui.vn',
			idn: false
		});
		expect(previewLink('http://hocvui.vn')).toEqual({ ok: false });
		expect(previewLink('https://')).toEqual({ ok: false });
		expect(previewLink('not a url')).toEqual({ ok: false });
	});
});

describe('order, rates, preview', () => {
	it('moves one id and clamps', () => {
		const ids = ['a', 'b', 'c', 'd'];
		expect(moveId(ids, 0, 2)).toEqual(['b', 'c', 'a', 'd']);
		expect(moveId(ids, 3, 0)).toEqual(['d', 'a', 'b', 'c']);
		expect(moveId(ids, 0, -4)).toEqual(ids);
		expect(moveId(ids, 3, 99)).toEqual(ids);
		expect(moveId(ids, 9, 0)).toEqual(ids);
		expect(ids).toEqual(['a', 'b', 'c', 'd']);
		expect(sameOrder(ids, [...ids])).toBe(true);
		expect(sameOrder(ids, ['b', 'a', 'c', 'd'])).toBe(false);
	});

	it('keeps every id exactly once whatever is moved', () => {
		fc.assert(
			fc.property(
				fc.uniqueArray(fc.string({ minLength: 1 }), { minLength: 1 }),
				fc.nat(20),
				fc.nat(20),
				(ids, from, to) => {
					expect([...moveId(ids, from, to)].sort()).toEqual([...ids].sort());
				}
			)
		);
	});

	it('gives the click rate with one decimal, nothing before a view', () => {
		expect(clickRate(1, 0)).toBeNull();
		expect(clickRate(3, 120)).toBe(2.5);
		expect(clickRate(0, 10)).toBe(0);
	});

	it('maps a status to a word and a tone', () => {
		expect(statusView('live').tone).toBe('ok');
		expect(statusView('inactive').label).toBe('admin.sponsors.status.inactive');
	});

	it('previews the public shape: an amount only when shown and set', () => {
		const base = {
			name: ' Học Vui ',
			tier: 'gold' as const,
			blurbVi: 'vi',
			blurbEn: 'en',
			logoUrl: null,
			amountMinor: 150_000,
			currency: 'VND' as const,
			showAmount: false
		};
		const hidden = previewSponsors(base);
		expect(hidden.gold).toHaveLength(1);
		expect(hidden.silver).toHaveLength(0);
		expect(hidden.gold[0]).not.toHaveProperty('amount');
		expect(hidden.gold[0]).toMatchObject({ id: 'preview', name: 'Học Vui', href: '#' });
		const shown = previewSponsors({ ...base, showAmount: true });
		expect(shown.gold[0]).toMatchObject({ amount: 150_000, currency: 'VND' });
		expect(
			previewSponsors({ ...base, showAmount: true, amountMinor: null }).gold[0]
		).not.toHaveProperty('amount');
	});
});
