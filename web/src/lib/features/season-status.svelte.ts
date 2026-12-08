import { getContext, onMount, setContext } from 'svelte';
import { invalidateAll } from '$app/navigation';
import { serverNowAt, type Anchor } from './time.js';

// The page's view of the season clock and of sync freshness. The server sends `serverNow` with the
// page (first paint only); `/api/season/status` then corrects the anchor every 30 s while the tab
// is visible, on return to the tab and when a countdown reaches zero. Ticking uses the monotonic
// clock, never the device clock.

export const STATUS_POLL_MS = 30_000;
export const ZERO_POLL_MS = 5_000;
/** Every open tab reloads its data when the season changes: spread them over 3 s. */
export const INVALIDATE_JITTER_MS = 3_000;

/**
 * `invalidateAll` after a random 0-3 s pause, so a season transition seen by thousands of tabs in
 * the same poll window does not reach the origin as one burst.
 */
export async function invalidateAllSpread(random: () => number = Math.random): Promise<void> {
	await new Promise((resolve) => setTimeout(resolve, random() * INVALIDATE_JITTER_MS));
	await invalidateAll();
}

export interface StatusBody {
	serverNow: number;
	season: { id: string; status: string; startsAt: number; endsAt: number } | null;
	sync: {
		available: boolean;
		stale: boolean;
		lagMs: number | null;
		lanePausedUntil: number | null;
	};
}

const isStatusBody = (value: unknown): value is StatusBody =>
	typeof value === 'object' &&
	value !== null &&
	typeof (value as StatusBody).serverNow === 'number' &&
	typeof (value as StatusBody).sync === 'object';

export class SeasonStatus {
	/** Bumped every second: reading it in a `$derived` makes the derived value tick. */
	tick = $state(0);
	anchor = $state<Anchor>({ server: 0, perf: 0 });
	status = $state<string | null>(null);
	stale = $state(false);
	lagMs = $state<number | null>(null);
	/** Set once the first poll answered: before it, `stale` is the server render's guess (false). */
	polled = $state(false);

	#interval: ReturnType<typeof setInterval> | null = null;
	#poll: ReturnType<typeof setTimeout> | null = null;
	#watching = false;

	constructor(serverNow: number, status: string | null) {
		this.anchor = {
			server: serverNow,
			perf: typeof performance === 'undefined' ? 0 : performance.now()
		};
		this.status = status;
	}

	/** The server's current time, as far as the monotonic clock can tell. */
	now(): number {
		void this.tick;
		return serverNowAt(this.anchor, typeof performance === 'undefined' ? 0 : performance.now());
	}

	async refresh(): Promise<void> {
		const sent = performance.now();
		try {
			const response = await fetch('/api/season/status', { cache: 'no-store' });
			if (!response.ok) return;
			const body: unknown = await response.json();
			if (!isStatusBody(body)) return;
			const received = performance.now();
			this.anchor = { server: body.serverNow, perf: sent + (received - sent) / 2 };
			this.stale = body.sync.stale;
			this.lagMs = body.sync.lagMs;
			this.polled = true;
			const next = body.season?.status ?? null;
			if (this.status !== null && next !== this.status) {
				this.status = next;
				await invalidateAllSpread();
			} else {
				this.status = next;
			}
		} catch {
			// offline: keep the last anchor, the next poll tries again
		}
	}

	/** Starts ticking and polling; returns the stop function (use it as an effect cleanup). */
	start(): () => void {
		if (this.#watching) return () => {};
		this.#watching = true;
		void this.refresh();
		this.#interval = setInterval(() => {
			if (!document.hidden) this.tick += 1;
		}, 1000);
		const schedule = () => {
			this.#poll = setTimeout(async () => {
				if (!document.hidden) await this.refresh();
				schedule();
			}, STATUS_POLL_MS);
		};
		schedule();
		const onVisible = () => {
			if (document.hidden) return;
			this.tick += 1;
			void this.refresh();
		};
		document.addEventListener('visibilitychange', onVisible);
		return () => {
			this.#watching = false;
			if (this.#interval) clearInterval(this.#interval);
			if (this.#poll) clearTimeout(this.#poll);
			document.removeEventListener('visibilitychange', onVisible);
		};
	}
}

const KEY = Symbol('arena-season-status');

export const setSeasonStatus = (store: SeasonStatus): SeasonStatus => {
	setContext(KEY, store);
	return store;
};

/** The shell's store; null outside the shell (tests, isolated components). */
export const useSeasonStatus = (): SeasonStatus | null =>
	getContext<SeasonStatus | undefined>(KEY) ?? null;

/**
 * The age of data computed at `at()` (UTC ms), ticking on the server clock. Undefined until the
 * component is mounted in the shell: the HTML is cached at the edge, so an age computed from its
 * `serverNow` would be wrong by the time anyone reads it. Call it during component init.
 */
export function useDataAge(at: () => number | null): { readonly ms: number | null | undefined } {
	const status = useSeasonStatus();
	let mounted = $state(false);
	onMount(() => {
		mounted = true;
	});
	const ms = $derived.by(() => {
		if (!mounted || !status) return undefined;
		const from = at();
		return from === null ? null : Math.max(0, status.now() - from);
	});
	return {
		get ms() {
			return ms;
		}
	};
}
