export const POLL_INTERVAL_MS = 10_000;
export const POLL_MAX_DELAY_MS = 120_000;

/**
 * The wait before the next poll: the base interval while requests succeed, doubling with every
 * consecutive failure up to a ceiling. `retryAfterMs` (a 429's `Retry-After`) wins when longer.
 */
export function nextDelay(
	failures: number,
	options: { base?: number; max?: number; retryAfterMs?: number } = {}
): number {
	const { base = POLL_INTERVAL_MS, max = POLL_MAX_DELAY_MS, retryAfterMs = 0 } = options;
	const backoff = Math.min(max, base * 2 ** Math.max(0, Math.min(failures, 16)));
	return Math.max(backoff, Math.min(max, retryAfterMs));
}

export type PollOutcome = { ok: true; done?: boolean } | { ok: false; retryAfterMs?: number };

export interface PollerEnv {
	visible: () => boolean;
	onVisibilityChange: (listener: () => void) => () => void;
	setTimer: (run: () => void, ms: number) => unknown;
	clearTimer: (handle: unknown) => void;
}

/**
 * Runs `tick` every interval while the tab is visible; stops while it is hidden and polls once
 * at once when it comes back. Never two requests in flight. Returns `stop`.
 */
export function startPolling(
	tick: () => Promise<PollOutcome>,
	env: PollerEnv,
	options: { base?: number; max?: number } = {}
): () => void {
	let failures = 0;
	let timer: unknown = null;
	let running = false;
	let stopped = false;

	const clear = (): void => {
		if (timer !== null) env.clearTimer(timer);
		timer = null;
	};
	const schedule = (ms: number): void => {
		clear();
		if (stopped || !env.visible()) return;
		timer = env.setTimer(() => void run(), ms);
	};
	const run = async (): Promise<void> => {
		timer = null;
		if (stopped || running) return;
		running = true;
		let outcome: PollOutcome;
		try {
			outcome = await tick();
		} catch {
			outcome = { ok: false };
		} finally {
			running = false;
		}
		if (stopped) return;
		if (outcome.ok) {
			failures = 0;
			if (outcome.done) return;
			schedule(nextDelay(0, options));
		} else {
			failures += 1;
			schedule(nextDelay(failures, { ...options, retryAfterMs: outcome.retryAfterMs }));
		}
	};
	const off = env.onVisibilityChange(() => {
		if (env.visible()) void run();
		else clear();
	});
	schedule(nextDelay(0, options));
	return () => {
		stopped = true;
		clear();
		off();
	};
}

export const browserEnv = (): PollerEnv => ({
	visible: () => document.visibilityState === 'visible',
	onVisibilityChange: (listener) => {
		document.addEventListener('visibilitychange', listener);
		return () => document.removeEventListener('visibilitychange', listener);
	},
	setTimer: (run, ms) => setTimeout(run, ms),
	clearTimer: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>)
});
