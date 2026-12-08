import type { ParticipationView } from './types.js';

export type FetchResult =
	| { kind: 'ok'; view: ParticipationView }
	| { kind: 'unauthenticated' }
	| { kind: 'error'; retryAfterMs?: number };

/**
 * Whether a session is signed in, asked of `/api/me` (which answers 200 either way): a visitor who
 * is signed out must not cost a failed request, and a failed request shows up as a console error.
 */
export async function probeSignedIn(fetcher: typeof fetch = fetch): Promise<boolean | null> {
	try {
		const response = await fetcher('/api/me', {
			headers: { accept: 'application/json' },
			credentials: 'same-origin',
			cache: 'no-store'
		});
		if (!response.ok) return null;
		return ((await response.json()) as { authenticated?: boolean }).authenticated === true;
	} catch {
		return null;
	}
}

/** One read of the player's own participation (never cached by the server or the browser). */
export async function fetchParticipation(
	fetcher: typeof fetch = fetch,
	signal?: AbortSignal
): Promise<FetchResult> {
	try {
		const response = await fetcher('/api/me/participation', {
			headers: { accept: 'application/json' },
			credentials: 'same-origin',
			cache: 'no-store',
			signal
		});
		if (response.status === 401) return { kind: 'unauthenticated' };
		if (response.status === 429) {
			const seconds = Number(response.headers.get('retry-after'));
			return {
				kind: 'error',
				...(Number.isFinite(seconds) && seconds > 0 ? { retryAfterMs: seconds * 1000 } : {})
			};
		}
		if (!response.ok) return { kind: 'error' };
		return { kind: 'ok', view: (await response.json()) as ParticipationView };
	} catch {
		return { kind: 'error' };
	}
}
