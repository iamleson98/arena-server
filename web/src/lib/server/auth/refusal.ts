export type RefusalCode =
	'unauthenticated' | 'forbidden' | 'step_up_required' | 'unavailable' | 'rate_limited';

const MESSAGES: Record<RefusalCode, string> = {
	unauthenticated: 'Sign in required',
	forbidden: 'Forbidden',
	step_up_required: 'Step-up verification required',
	unavailable: 'Service unavailable',
	rate_limited: 'Too many requests'
};

/** SvelteKit's `enhance` marks a form-action fetch with this header. */
export const isActionRequest = (headers: Pick<Headers, 'get'> | undefined): boolean =>
	headers?.get('x-sveltekit-action') === 'true';

/**
 * A refusal made by the hook, before any route runs. A form-action fetch (`x-sveltekit-action:
 * true`) expects SvelteKit's action protocol: anything else is read as a *success* by `enhance`
 * (and so by sui's `suiEnhance`), so the body is `{type:'error', error:{message, code}}` with
 * the real status. Every other caller gets `{error, code, message}` JSON (which SvelteKit's
 * client also surfaces as `page.error` when a data request is refused).
 */
export function refusal(
	headers: Pick<Headers, 'get'> | undefined,
	status: number,
	code: RefusalCode
): Response {
	const message = MESSAGES[code];
	const body = isActionRequest(headers)
		? { type: 'error', error: { message, code } }
		: { error: code, code, message };
	return new Response(JSON.stringify(body), {
		status,
		headers: { 'content-type': 'application/json' }
	});
}
