import { disqualifyAction } from '#lib/features/admin/participants/actions.server.js';
import {
	award,
	finalise,
	pgn,
	resync,
	revoke,
	tie
} from '#lib/features/admin/review/actions.server.js';
import { reviewLoad } from '#lib/features/admin/review/load.server.js';
import type { Actions, PageServerLoad } from './$types';

// EVIDENCE: the manifest (server/auth/admin-routes.ts) gates even the GET behind a fresh step-up.
export const prerender = false;

export const load: PageServerLoad = (event) => reviewLoad(event);

export const actions: Actions = {
	finalise,
	resync,
	tie,
	pgn,
	disqualify: disqualifyAction,
	revoke,
	award
};
