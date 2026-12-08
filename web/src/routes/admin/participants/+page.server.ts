import {
	approve,
	bulkApprove,
	disqualifyAction,
	reinstate,
	remove
} from '#lib/features/admin/participants/actions.server.js';
import { participantsLoad } from '#lib/features/admin/participants/load.server.js';
import type { Actions, PageServerLoad } from './$types';

export const prerender = false;

export const load: PageServerLoad = (event) => participantsLoad(event);

export const actions: Actions = {
	approve,
	bulkApprove,
	remove,
	reinstate,
	disqualify: disqualifyAction
};
