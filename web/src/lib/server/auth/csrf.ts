import { checkOrigin, type OriginDecision } from '../http/headers.ts';

const STATE_CHANGING = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/**
 * Strict same-origin proof for a state-changing request: `Origin` must be present and equal
 * the configured origin, and a browser-supplied `Sec-Fetch-Site` must be `same-origin`.
 */
export function verifySameOrigin(request: Request, allowedOrigin: string): OriginDecision {
	const origin = request.headers.get('origin');
	if (origin === null) return { ok: false, reason: 'missing origin' };
	if (origin !== allowedOrigin) return { ok: false, reason: 'cross-origin request' };
	const site = request.headers.get('sec-fetch-site');
	if (site !== null && site !== 'same-origin') return { ok: false, reason: 'cross-site request' };
	return { ok: true };
}

/**
 * The request gate of `hooks.server.ts`: the existing Origin check for JSON endpoints, plus the
 * strict proof for every state-changing request. That includes form posts (form actions,
 * `/auth/logout`), which the existing check leaves to SvelteKit's own CSRF guard.
 */
export function checkRequestOrigin(request: Request, allowedOrigin: string): OriginDecision {
	const decision = checkOrigin(request, allowedOrigin);
	if (!decision.ok || !STATE_CHANGING.has(request.method)) return decision;
	return verifySameOrigin(request, allowedOrigin);
}
