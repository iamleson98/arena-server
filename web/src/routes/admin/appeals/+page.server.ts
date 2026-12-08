import { decide, followUp } from '#lib/features/admin/appeals/actions.server.js';
import { appealsLoad } from '#lib/features/admin/appeals/load.server.js';
import type { Actions, PageServerLoad } from './$types';

export const prerender = false;

export const load: PageServerLoad = (event) => appealsLoad(event);

export const actions: Actions = { decide, followUp };
