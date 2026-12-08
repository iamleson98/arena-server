import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { en } from '../src/lib/i18n/locales/en.ts';
import { vi } from '../src/lib/i18n/locales/vi.ts';
import { translate } from '../src/lib/i18n/index.ts';
import { localePath, splitLocalePath } from '../src/lib/i18n/locales.ts';

describe('dictionaries', () => {
	it('have the same keys in Vietnamese and English', () => {
		const viKeys = Object.keys(vi).sort();
		const enKeys = Object.keys(en).sort();
		expect(viKeys.filter((k) => !(k in en))).toEqual([]);
		expect(enKeys.filter((k) => !(k in vi))).toEqual([]);
	});

	it('have no empty values', () => {
		for (const dictionary of [vi, en])
			for (const [key, value] of Object.entries(dictionary)) expect(value, key).not.toBe('');
	});

	it('use the same {placeholders} in both languages', () => {
		const names = (text: string) => [...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();
		for (const key of Object.keys(vi) as (keyof typeof vi)[])
			expect(names(en[key]), key).toEqual(names(vi[key]));
	});
});

describe('translate', () => {
	it('fills placeholders', () => {
		expect(translate('en', 'dev.sui.greeting', { name: 'Ada' })).toBe('Hello, Ada!');
		expect(translate('vi', 'dev.sui.greeting', { name: 'Ada' })).toBe('Xin chào, Ada!');
	});
});

describe('locale paths', () => {
	it('keeps Vietnamese at the root and English under /en', () => {
		expect(localePath('/', 'vi')).toBe('/');
		expect(localePath('/', 'en')).toBe('/en');
		expect(localePath('/standings', 'en')).toBe('/en/standings');
		expect(splitLocalePath('/en/standings')).toEqual({ path: '/standings', locale: 'en' });
		expect(splitLocalePath('/en')).toEqual({ path: '/', locale: 'en' });
		expect(splitLocalePath('/standings')).toEqual({ path: '/standings', locale: 'vi' });
	});
});

describe('locale paths (property)', () => {
	it('round-trip: split(localePath(p, l)) gives back p and l', () => {
		const segment = fc.stringMatching(/^[a-z0-9-]{1,12}$/).filter((s) => s !== 'en');
		fc.assert(
			fc.property(
				fc.array(segment, { maxLength: 3 }),
				fc.constantFrom<'vi' | 'en'>('vi', 'en'),
				(parts, locale) => {
					const path = '/' + parts.join('/');
					expect(splitLocalePath(localePath(path, locale))).toEqual({ path, locale });
				}
			)
		);
	});
});
