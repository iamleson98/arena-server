import type { RequestEvent } from '@sveltejs/kit';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { handle } from '../src/hooks.server.ts';

const ORIGIN = 'https://chess.example.org';

function run(request: Request, resolveWith: () => Response, params: Record<string, string> = {}) {
	const event = {
		request,
		url: new URL(request.url),
		params,
		route: { id: '/x' },
		locals: {}
	} as unknown as RequestEvent;
	const resolve = (() => Promise.resolve(resolveWith())) as Parameters<
		typeof handle
	>[0]['resolve'];
	return handle({ event, resolve });
}

const page = () =>
	new Response('<html></html>', {
		headers: { 'content-type': 'text/html', 'set-cookie': 'tracker=1' }
	});

let previous: string | undefined;
beforeEach(() => {
	previous = process.env.ORIGIN;
	process.env.ORIGIN = ORIGIN;
});
afterEach(() => {
	if (previous === undefined) delete process.env.ORIGIN;
	else process.env.ORIGIN = previous;
});

describe('handle', () => {
	it('serves anonymous HTML cacheable, cookie-free and with a request id', async () => {
		const response = await run(new Request(`${ORIGIN}/standings?token=secret`), page);
		expect(response.headers.get('cache-control')).toBe(
			'public, s-maxage=30, stale-while-revalidate=120'
		);
		expect(response.headers.has('set-cookie')).toBe(false);
		expect(response.headers.get('x-request-id')).toMatch(/^[0-9a-f-]{36}$/);
		expect(response.headers.get('x-content-type-options')).toBe('nosniff');
	});

	it('refuses a cross-origin JSON POST before the route runs', async () => {
		let reached = false;
		const request = new Request(`${ORIGIN}/api/x`, {
			method: 'POST',
			headers: { 'content-type': 'application/json', origin: 'https://evil.example' },
			body: '{}'
		});
		const response = await run(request, () => {
			reached = true;
			return new Response('ok');
		});
		expect(response.status).toBe(403);
		expect(reached).toBe(false);
		expect(response.headers.get('cache-control')).toBe('no-store');
	});

	it('keeps API responses no-store with a deny-all CSP', async () => {
		const response = await run(new Request(`${ORIGIN}/api/time`), () =>
			Response.json({ now: 1 })
		);
		expect(response.headers.get('cache-control')).toBe('no-store');
		expect(response.headers.get('content-security-policy')).toContain("default-src 'none'");
	});
});
