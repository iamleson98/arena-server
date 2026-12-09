import type { PerfSlug } from '#lib/server/portal/types.js';

/**
 * Arena's perf names, fastest first, for the browser and the route matcher (the server's
 * `PERF_NAMES` in `server/arena/types.ts`; a unit test keeps the two equal).
 */
export const PERF_SLUGS: readonly PerfSlug[] = [
	'ultrabullet',
	'bullet',
	'blitz',
	'rapid',
	'classical'
];

/** The leaderboard `/leaderboard` opens on. */
export const DEFAULT_PERF: PerfSlug = 'blitz';

export const isPerfSlug = (value: string): value is PerfSlug =>
	(PERF_SLUGS as readonly string[]).includes(value);
