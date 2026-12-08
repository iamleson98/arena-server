import { describe, expect, it, vi } from 'vitest';
import { TicketError, portalTicketSource } from '../../src/lib/arena-client/ticket.ts';

const answer = (status: number, body: unknown) => async () =>
	new Response(JSON.stringify(body), {
		status,
		headers: { 'content-type': 'application/json' }
	});

/** The failure and refusal a source throws. */
async function failure(fetcher: typeof fetch) {
	try {
		await portalTicketSource('/api/play/ticket', fetcher)();
	} catch (error) {
		expect(error).toBeInstanceOf(TicketError);
		const { failure, refusal } = error as TicketError;
		return { failure, refusal };
	}
	throw new Error('expected a TicketError');
}

describe('portalTicketSource', () => {
	it('POSTs same-origin, never cached, and returns the ticket', async () => {
		const fetcher = vi.fn(answer(200, { ticket: 'v4.public.abc', exp: 1 }));
		await expect(portalTicketSource('/api/play/ticket', fetcher)()).resolves.toBe(
			'v4.public.abc'
		);
		expect(fetcher).toHaveBeenCalledWith('/api/play/ticket', {
			method: 'POST',
			credentials: 'same-origin',
			cache: 'no-store',
			headers: { accept: 'application/json' }
		});
	});

	it('tells signed-out, refused (with the reason) and unavailable apart', async () => {
		expect(await failure(answer(401, { error: 'unauthenticated' }))).toEqual({
			failure: 'signed-out',
			refusal: null
		});
		for (const reason of ['email_unverified', 'rules_not_accepted', 'account_disabled']) {
			expect(await failure(answer(403, { error: reason }))).toEqual({
				failure: 'refused',
				refusal: reason
			});
		}
		expect(await failure(answer(403, { error: 'forbidden' }))).toEqual({
			failure: 'refused',
			refusal: null
		});
		for (const fetcher of [
			answer(429, { error: 'rate_limited' }),
			answer(503, { error: 'unavailable' }),
			answer(200, { ticket: 'not a ticket' }),
			async () => {
				throw new TypeError('network');
			}
		]) {
			expect(await failure(fetcher)).toEqual({ failure: 'unavailable', refusal: null });
		}
	});
});
