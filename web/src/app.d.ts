import type { AuthSession, AuthUser } from '#lib/server/auth/roles.js';

declare global {
	namespace App {
		interface Error {
			message: string;
			/**
			 * Set by the auth guards (`requireUser`, `requireAdmin`, `requireFreshCode`) and by the
			 * hook's own refusals; the admin UI maps it to a localised message.
			 */
			code?:
				| 'unauthenticated'
				| 'forbidden'
				| 'step_up_required'
				| 'code_required'
				| 'invalid_code'
				| 'locked'
				| 'rate_limited'
				| 'unavailable'
				| 'not_enrolled'
				| 'already_enrolled'
				| 'expired'
				| 'session_gone'
				| 'bad_request';
			/** With `locked` and `rate_limited`: when to try again. */
			retryAfterSeconds?: number;
		}
		interface Locals {
			requestId: string;
			/**
			 * True for any request that carried a session cookie, whether or not it still maps
			 * to a live session: such a response is never cacheable.
			 */
			hasSession: boolean;
			/** The signed-in user; set only when the request carried a live session cookie. */
			user: AuthUser | null;
			session: AuthSession | null;
			/**
			 * The Cloudflare Access identity (`email` claim) of a verified `/admin/**` request;
			 * `null` elsewhere and when the Access gate is off. Recorded in admin audit rows.
			 */
			accessEmail: string | null;
		}
	}
}

export {};
