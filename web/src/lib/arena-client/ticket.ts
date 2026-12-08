// Where a player socket gets its ticket (PROTOCOL §5.2): the portal signs it for the signed-in
// user at `POST /api/play/ticket`. The ticket travels in the first WebSocket frame only, never in
// a URL.
import { z } from 'zod';

/** Why the portal refuses a signed-in user a ticket: the 403 body is `{"error":<reason>}`. */
export const TICKET_REFUSALS = [
	'account_disabled',
	'email_unverified',
	'guardian_pending',
	'rules_not_accepted',
	'name_invalid'
] as const;
export type TicketRefusal = (typeof TICKET_REFUSALS)[number];

export type TicketFailure =
	/** The portal has no signed-in user (401): the page offers sign-in. */
	| 'signed-out'
	/** The portal refuses this user a ticket (403): see `TicketError.refusal`. */
	| 'refused'
	/** Network error, 429 or 5xx: retried with backoff. */
	| 'unavailable';

export class TicketError extends Error {
	readonly failure: TicketFailure;
	/** With `refused`: the portal's reason, `null` when the answer named none. */
	readonly refusal: TicketRefusal | null;

	constructor(failure: TicketFailure, refusal: TicketRefusal | null = null) {
		super(`ticket ${failure}`);
		this.name = 'TicketError';
		this.failure = failure;
		this.refusal = refusal;
	}
}

/** Supplies a fresh single-use ticket, or throws a `TicketError`. */
export type TicketSource = () => Promise<string>;

const ticketBody = z.object({ ticket: z.string().startsWith('v4.public.') });
const refusalBody = z.object({ error: z.enum(TICKET_REFUSALS) });

/**
 * The one function that asks the portal for a ticket: `POST <url>` with the session cookie
 * (same origin: the browser adds the `Origin` header the portal's CSRF check requires), answer
 * `{"ticket":"v4.public...","exp":<unix ms>}`, never cached.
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
		if (response.status === 403) {
			const refused = refusalBody.safeParse(await response.json().catch(() => null));
			throw new TicketError('refused', refused.success ? refused.data.error : null);
		}
		if (!response.ok) throw new TicketError('unavailable');
		const parsed = ticketBody.safeParse(await response.json().catch(() => null));
		if (!parsed.success) throw new TicketError('unavailable');
		return parsed.data.ticket;
	};
}
