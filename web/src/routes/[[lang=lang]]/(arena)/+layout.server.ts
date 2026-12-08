import type { LayoutServerLoad } from './$types';

// The arena game server's base URL (PUBLIC_ARENA_URL; the CSP connect-src gets the same value at
// build time). The browser talks to it directly (`/ws`, `/watch`, `/pub/v1`); loads never do.
export const load: LayoutServerLoad = () => ({ arenaUrl: process.env.PUBLIC_ARENA_URL || null });
