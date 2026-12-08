/**
 * A server-anchored clock: `now()` is the server's `serverNow` plus the monotonic time elapsed
 * since it arrived, so a wrong device clock never moves a deadline. `tick` re-renders readers.
 */
export function createServerClock() {
	let anchorServer = Date.now();
	let anchorMono = 0;
	let tick = $state(0);

	const now = (): number => {
		void tick;
		return anchorServer + (performance.now() - anchorMono);
	};
	return {
		/** Re-anchor on a fresh server time (each poll). */
		sync(serverNow: number): void {
			anchorServer = serverNow;
			anchorMono = performance.now();
			tick += 1;
		},
		now,
		/** Start ticking each second while the tab is visible; returns the stop function. */
		run(): () => void {
			const handle = setInterval(() => {
				if (document.visibilityState === 'visible') tick += 1;
			}, 1000);
			return () => clearInterval(handle);
		}
	};
}
