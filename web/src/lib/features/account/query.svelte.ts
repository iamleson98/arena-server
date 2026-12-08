import { startPolling, browserEnv } from '../join/polling.js';
import { fetchParticipation, probeSignedIn } from './client.js';
import type { ParticipationView } from './types.js';

export type QueryState = 'loading' | 'ready' | 'unauthenticated' | 'error';

/** The signed-in player's participation as a reactive query: load, refresh and optional polling. */
export function createParticipationQuery() {
	let state = $state<QueryState>('loading');
	let view = $state<ParticipationView | null>(null);
	let stopPolling: (() => void) | null = null;

	async function refresh(): Promise<boolean> {
		// the first read asks the cheap, always-200 endpoint whether anyone is signed in
		if (view === null && (await probeSignedIn()) === false) {
			state = 'unauthenticated';
			return true;
		}
		const result = await fetchParticipation();
		if (result.kind === 'ok') {
			view = result.view;
			state = 'ready';
		} else if (result.kind === 'unauthenticated') {
			view = null;
			state = 'unauthenticated';
		} else if (view === null) {
			state = 'error';
		}
		return result.kind !== 'error';
	}

	return {
		get state() {
			return state;
		},
		get view() {
			return view;
		},
		refresh,
		retry: () => {
			state = 'loading';
			return refresh();
		},
		/** Poll every ten seconds while the tab is visible; `until` ends the polling. */
		poll(until: () => boolean = () => false): () => void {
			stopPolling?.();
			stopPolling = startPolling(async () => {
				const result = await fetchParticipation();
				if (result.kind === 'ok') {
					view = result.view;
					state = 'ready';
					return { ok: true, done: until() };
				}
				if (result.kind === 'unauthenticated') {
					view = null;
					state = 'unauthenticated';
					return { ok: true, done: true };
				}
				return {
					ok: false,
					...(result.retryAfterMs ? { retryAfterMs: result.retryAfterMs } : {})
				};
			}, browserEnv());
			return () => {
				stopPolling?.();
				stopPolling = null;
			};
		}
	};
}
