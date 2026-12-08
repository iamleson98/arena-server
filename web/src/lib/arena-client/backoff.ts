// Reconnect delays (PROTOCOL §5.6): exponential from 1 s, doubling, capped at 30 s, with full
// jitter (a uniformly random delay below the step), so a restart does not bring every client
// back in the same instant.

export const BACKOFF_FIRST_MS = 1000;
export const BACKOFF_CAP_MS = 30_000;
/** Extra random delay added to a server-given `retry-after`. */
export const RETRY_AFTER_JITTER_MS = 1000;

/** Full-jitter delay of reconnect attempt `attempt` (0 = the first retry). */
export function backoffDelay(attempt: number, random: () => number): number {
	const step = Math.min(BACKOFF_CAP_MS, BACKOFF_FIRST_MS * 2 ** Math.max(0, attempt));
	return Math.floor(random() * step);
}

/** A server-given delay (4503 `retry-after`) plus jitter. */
export function retryAfterDelay(afterMs: number, random: () => number): number {
	return afterMs + Math.floor(random() * RETRY_AFTER_JITTER_MS);
}
