import { create } from '#lib/features/admin/seasons/actions.server.js';
import { newLoad } from '#lib/features/admin/seasons/load.server.js';
import type { Actions, PageServerLoad } from './$types';

export const prerender = false;

export const load: PageServerLoad = (event) => newLoad(event);

export const actions: Actions = { create };
