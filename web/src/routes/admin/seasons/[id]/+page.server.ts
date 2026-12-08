import {
	createTournament,
	invite,
	plan,
	revoke,
	update
} from '#lib/features/admin/seasons/actions.server.js';
import { detailLoad } from '#lib/features/admin/seasons/load.server.js';
import type { Actions, PageServerLoad } from './$types';

export const prerender = false;

export const load: PageServerLoad = (event) => detailLoad(event);

export const actions: Actions = { update, invite, revoke, plan, createTournament };
