import { describe, expect, it } from 'vitest';
import {
	applyCacheRules,
	applySecurityHeaders,
	checkOrigin,
	PUBLIC_CACHE_CONTROL
} from '../src/lib/server/http/headers.ts';

const ORIGIN = 'https://chess.example.org';
const post = (headers: Record<string, string>, method = 'POST') =>
	new Request(`${ORIGIN}/api/x`, { method, headers, body: '{}' });

describe('checkOrigin', () => {
	it('lets safe methods through', () => {
		expect(checkOrigin(new Request(`${ORIGIN}/`), ORIGIN).ok).toBe(true);
	});

	it.each(['POST', 'PUT', 'PATCH', 'DELETE'])('accepts %s from the app origin', (method) => {
		const request = post({ 'content-type': 'application/json', origin: ORIGIN }, method);
		expect(checkOrigin(request, ORIGIN).ok).toBe(true);
	});

	it('refuses a foreign or missing Origin on JSON requests', () => {
		const json = { 'content-type': 'application/json' };
		expect(checkOrigin(post({ ...json, origin: 'https://evil.example' }), ORIGIN)).toEqual({
			ok: false,
			reason: 'cross-origin request'
		});
		expect(checkOrigin(post({ ...json, origin: `${ORIGIN}.evil.example` }), ORIGIN).ok).toBe(
			false
		);
		expect(checkOrigin(post(json), ORIGIN)).toEqual({ ok: false, reason: 'missing origin' });
	});

	it('leaves form posts to SvelteKit own CSRF check', () => {
		const form = post({ 'content-type': 'application/x-www-form-urlencoded' });
		expect(checkOrigin(form, ORIGIN).ok).toBe(true);
	});
});

describe('applySecurityHeaders', () => {
	it('sets HSTS, nosniff, referrer and permissions policies', () => {
		const headers = new Headers({ 'content-type': 'text/html' });
		applySecurityHeaders(headers);
		expect(headers.get('strict-transport-security')).toContain('max-age=');
		expect(headers.get('x-content-type-options')).toBe('nosniff');
		expect(headers.get('referrer-policy')).toBe('strict-origin-when-cross-origin');
		expect(headers.get('permissions-policy')).toContain('camera=()');
		expect(headers.has('content-security-policy')).toBe(false); // pages get theirs from SvelteKit
	});

	it("keeps a handler's own Referrer-Policy (the sponsor redirect sends no-referrer)", () => {
		const headers = new Headers({ 'referrer-policy': 'no-referrer' });
		applySecurityHeaders(headers);
		expect(headers.get('referrer-policy')).toBe('no-referrer');
	});

	it('gives non-HTML responses a deny-all CSP', () => {
		const headers = new Headers({ 'content-type': 'application/json' });
		applySecurityHeaders(headers);
		expect(headers.get('content-security-policy')).toContain("default-src 'none'");
		expect(headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
	});
});

describe('applyCacheRules', () => {
	const run = (
		pathname: string,
		extra: Partial<Parameters<typeof applyCacheRules>[0]> = {},
		contentType = 'text/html'
	) => {
		const headers = extra.headers ?? new Headers({ 'content-type': contentType });
		applyCacheRules({
			method: 'GET',
			status: 200,
			hasSession: false,
			headers,
			pathname,
			...extra
		});
		return headers;
	};

	it('makes anonymous public pages edge-cacheable and strips Set-Cookie', () => {
		const headers = new Headers({ 'content-type': 'text/html', 'set-cookie': 'a=b' });
		run('/standings', { headers });
		expect(headers.get('cache-control')).toBe(PUBLIC_CACHE_CONTROL);
		expect(headers.get('cache-control')).toBe(
			'public, s-maxage=30, stale-while-revalidate=120'
		);
		expect(headers.has('set-cookie')).toBe(false);
	});

	it.each(['/api/time', '/admin', '/admin/seasons', '/r/abc', '/healthz'])(
		'marks %s no-store',
		(path) => {
			expect(run(path).get('cache-control')).toBe('no-store');
		}
	);

	it('marks anything that read a session no-store', () => {
		expect(run('/', { hasSession: true }).get('cache-control')).toBe('no-store');
	});

	describe('public live standings', () => {
		const live = 'public, s-maxage=5, stale-while-revalidate=10';
		const headersWith = () =>
			new Headers({ 'content-type': 'application/json', 'cache-control': live });

		it('keeps its own short shared-cache header for anonymous GET 200 and strips cookies', () => {
			const headers = headersWith();
			headers.set('set-cookie', 'a=b');
			run('/api/live/standings', { headers });
			expect(headers.get('cache-control')).toBe(live);
			expect(headers.has('set-cookie')).toBe(false);
		});

		it('is still no-store with a session, on errors, on other methods or without its own header', () => {
			expect(
				run('/api/live/standings', { headers: headersWith(), hasSession: true }).get(
					'cache-control'
				)
			).toBe('no-store');
			expect(
				run('/api/live/standings', { headers: headersWith(), status: 500 }).get(
					'cache-control'
				)
			).toBe('no-store');
			expect(
				run('/api/live/standings', { headers: headersWith(), method: 'POST' }).get(
					'cache-control'
				)
			).toBe('no-store');
			expect(run('/api/live/standings', {}, 'application/json').get('cache-control')).toBe(
				'no-store'
			);
		});

		it('does not open any other /api path', () => {
			expect(run('/api/season/status', { headers: headersWith() }).get('cache-control')).toBe(
				'no-store'
			);
		});
	});

	describe('public sponsors', () => {
		const sponsors = 'public, s-maxage=60, stale-while-revalidate=120';
		const headersWith = () =>
			new Headers({ 'content-type': 'application/json', 'cache-control': sponsors });

		it('keeps its shared-cache header for anonymous GET 200 and strips cookies', () => {
			const headers = headersWith();
			headers.set('set-cookie', 'a=b');
			run('/api/sponsors', { headers });
			expect(headers.get('cache-control')).toBe(sponsors);
			expect(headers.has('set-cookie')).toBe(false);
		});

		it('is no-store with a session, on errors and on other methods', () => {
			for (const extra of [{ hasSession: true }, { status: 500 }, { method: 'POST' }])
				expect(
					run('/api/sponsors', { headers: headersWith(), ...extra }).get('cache-control')
				).toBe('no-store');
		});

		it('does not open the click redirect or the beacon', () => {
			for (const path of ['/r/01ABC', '/api/i'])
				expect(run(path, { headers: headersWith() }).get('cache-control')).toBe('no-store');
		});
	});

	it('marks errors and state-changing methods no-store', () => {
		expect(run('/nope', { status: 404 }).get('cache-control')).toBe('no-store');
		expect(run('/x', { method: 'POST' }).get('cache-control')).toBe('no-store');
	});

	it('defaults non-HTML responses to no-store but keeps a handler header', () => {
		expect(run('/feed.json', {}, 'application/json').get('cache-control')).toBe('no-store');
		const own = new Headers({ 'content-type': 'image/webp', 'cache-control': 'max-age=60' });
		run('/media/a.webp', { headers: own });
		expect(own.get('cache-control')).toBe('max-age=60');
	});
});
