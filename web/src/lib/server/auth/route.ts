import { error, redirect } from '@sveltejs/kit';
import { logger } from '../http/logger.ts';
import { verifySameOrigin } from './csrf.ts';
import type { AuthFailure } from './oidc.ts';
import { safeErrorMessage } from './scrub.ts';

/** Where a failed sign-in lands: the reason is one of a fixed list, never request data. */
export const authErrorLocation = (reason: AuthFailure): string => `/auth/error?reason=${reason}`;

/** Logs a broken environment (ORIGIN, client id, secrets); the detail never reaches the client. */
export const logConfigFailure = (requestId: string, cause: unknown): void =>
	logger.error({ requestId, detail: safeErrorMessage(cause) }, 'sign-in is not configured');

/** A broken environment ends a browser flow on the error page. */
export function configFailure(requestId: string, cause: unknown): never {
	logConfigFailure(requestId, cause);
	redirect(303, authErrorLocation('not_configured'));
}

/** Refuses a state-changing request that is not provably same-origin (403). */
export function requireSameOrigin(request: Request, origin: string): void {
	if (!verifySameOrigin(request, origin).ok) error(403, { message: 'Forbidden' });
}
