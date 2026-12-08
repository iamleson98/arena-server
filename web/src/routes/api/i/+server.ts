import { db } from '#lib/server/db/index.js';
import { beaconResponse } from '#lib/server/sponsors/http.js';
import { sponsorStats } from '#lib/server/sponsors/runtime.js';
import type { RequestHandler } from './$types';

// sendBeacon target: Origin-checked by the hook, never reads a session, always 204.
export const POST: RequestHandler = ({ request, getClientAddress }) => {
	let address: string | null = null;
	try {
		address = getClientAddress();
	} catch {
		// An unknown address is not counted.
	}
	return beaconResponse(db(), sponsorStats(), { request, address, now: Date.now() });
};
