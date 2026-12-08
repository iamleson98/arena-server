// Where a player socket gets its ticket (PROTOCOL §5.2): the portal signs it for the signed-in
// user. The ticket travels in the first WebSocket frame only, never in a URL.
import { z } from 'zod';

export type TicketFailure =
	/** The portal has no signed-in user (401): the page offers sign-in. */
	| 'signed-out'
	/** The portal refuses this user a ticket (403: banned, rules not accepted). */
	| 'refused'
	/** Network error, 429 or 5xx: retried with backoff. */
	| 'unavailable';

export class TicketError extends Error {
	readonly failure: TicketFailure;

	constructor(failure: TicketFailure) {
		super(`ticket ${failure}`);
		this.name = 'TicketError';
		this.failure = failure;
	}
}

/** Supplies a fresh single-use ticket, or throws a `TicketError`. */
export type TicketSource = () => Promise<string>;

const ticketBody = z.object({ ticket: z.string().startsWith('v4.public.') });

/**
 * The one function that asks the portal for a ticket: `POST <url>` with the session cookie
 * (same origin), answer `{"ticket":"v4.public..."}`, never cached.
 */
export function portalTicketSource(url: string, fetcher: typeof fetch = fetch): TicketSource {
	return async () => {
		let response: Response;
		try {
			response = await fetcher(url, {
				method: 'POST',
				credentials: 'same-origin',
				cache: 'no-store',
				headers: { accept: 'application/json' }
			});
		} catch {
			throw new TicketError('unavailable');
		}
		if (response.status === 401) throw new TicketError('signed-out');
		if (response.status === 403) throw new TicketError('refused');
		if (!response.ok) throw new TicketError('unavailable');
		const parsed = ticketBody.safeParse(await response.json().catch(() => null));
		if (!parsed.success) throw new TicketError('unavailable');
		return parsed.data.ticket;
	};
}
