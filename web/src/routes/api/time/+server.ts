import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';

// The countdown's server clock: never cached, never read from HTML.
export const GET: RequestHandler = () => json({ now: Date.now() });
