import { LINK_TOKEN } from '#lib/schemas/auth.js';
import type { AccountInfo } from './types.js';

export type AccountResult =
	{ kind: 'ok'; account: AccountInfo } | { kind: 'unauthenticated' } | { kind: 'error' };

/** One read of the signed-in account (never cached by the server or the browser). */
export async function fetchAccount(fetcher: typeof fetch = fetch): Promise<AccountResult> {
	try {
		const response = await fetcher('/api/me/account', {
			headers: { accept: 'application/json' },
			credentials: 'same-origin',
			cache: 'no-store'
		});
		if (response.status === 401) return { kind: 'unauthenticated' };
		if (!response.ok) return { kind: 'error' };
		const body = (await response.json()) as { account?: AccountInfo };
		return body.account ? { kind: 'ok', account: body.account } : { kind: 'error' };
	} catch {
		return { kind: 'error' };
	}
}

/**
 * The token of an emailed link. Links carry it in the URL fragment, which the browser never
 * sends to a server (no access log, no Referer); the page reads it once, then drops the
 * fragment from the address bar and history (`useLinkToken`).
 */
export function linkToken(hash: string): string | null {
	const raw = hash.startsWith('#') ? hash.slice(1) : hash;
	return LINK_TOKEN.test(raw) ? raw : null;
}
