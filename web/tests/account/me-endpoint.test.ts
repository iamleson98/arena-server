import { describe, expect, it } from 'vitest';
import { GET } from '../../src/routes/api/me/+server.ts';

type Event = Parameters<typeof GET>[0];

const anonymousEvent = (getClientAddress: () => string) =>
	({
		locals: { hasSession: false, user: null, session: null, requestId: 'r' },
		getClientAddress
	}) as unknown as Event;

describe('GET /api/me without a session', () => {
	it('answers the constant anonymous body, never cached', async () => {
		const response = await GET(anonymousEvent(() => '203.0.113.9'));
		expect(response.status).toBe(200);
		expect(response.headers.get('cache-control')).toBe('no-store');
		expect(await response.json()).toEqual({
			authenticated: false,
			user: null,
			roles: [],
			permissions: [],
			season: null,
			session: null
		});
	});

	it('never reaches a limiter: far more calls than the per-address budget all succeed', async () => {
		const event = anonymousEvent(() => '203.0.113.10');
		for (let i = 0; i < 500; i++) expect((await GET(event)).status).toBe(200);
	});

	it('does not even resolve the client address', async () => {
		const response = await GET(
			anonymousEvent(() => {
				throw new Error('no address');
			})
		);
		expect(response.status).toBe(200);
	});
});
