import { describe, expect, it } from 'vitest';
import { safeReturnTo } from '../../src/lib/server/auth/return-to.ts';

describe('safeReturnTo', () => {
	it.each([
		['/', '/'],
		['/standings', '/standings'],
		['/en/standings?tab=top', '/en/standings?tab=top'],
		['/profile/magnus', '/profile/magnus'],
		['/a/./b', '/a/b'],
		['/search?q=a%2Fb', '/search?q=a%2Fb']
	])('keeps the same-origin path %s', (raw, expected) => {
		expect(safeReturnTo(raw)).toBe(expected);
	});

	it.each([
		['//evil.com'],
		['//evil.com/path'],
		['///evil.com'],
		['/\\evil.com'],
		['/\\/evil.com'],
		['\\evil.com'],
		['\\\\evil.com'],
		['https://evil.example'],
		['http://evil.example/'],
		['//localhost'],
		['javascript:alert(1)'],
		['data:text/html,<script>alert(1)</script>'],
		['evil.com'],
		['standings'],
		[''],
		['/%2F/evil.com'],
		['/%2f%2fevil.com'],
		['/%5Cevil.com'],
		['/%5cevil.com'],
		['/%252F/ok-but-double-encoded%5Cx'],
		['/%09/evil.com'],
		['/\t/evil.com'],
		['/\n/evil.com'],
		['/\r/evil.com'],
		['/ /evil.com\u0000'],
		['/..//evil.com'],
		['/.//evil.com'],
		['/%2e%2e//evil.com'],
		['/a/..//evil.com'],
		['/%'],
		['/auth/login'],
		['/auth'],
		['/auth/callback?code=1'],
		['/%61uth/login']
	])('replaces %j with the home page', (raw) => {
		expect(safeReturnTo(raw)).toBe('/');
	});

	it('treats non-strings and missing values as the home page', () => {
		for (const value of [undefined, null, 12, {}, ['/x'], true]) {
			expect(safeReturnTo(value)).toBe('/');
		}
	});

	it('never returns anything that could leave the origin', () => {
		const inputs = ['/a', '/..//x', '//x', '/\\x', '/%2F%2Fx', '/q?next=//evil', '/p#//x'];
		for (const raw of inputs) {
			const result = safeReturnTo(raw);
			expect(result.startsWith('/')).toBe(true);
			expect(result.startsWith('//')).toBe(false);
			expect(result).not.toContain('\\');
			expect(new URL(result, 'https://site.example').origin).toBe('https://site.example');
		}
	});
});

describe('safeReturnTo length', () => {
	it('refuses an oversized value', () => {
		expect(safeReturnTo('/' + 'a'.repeat(600))).toBe('/');
	});
});
