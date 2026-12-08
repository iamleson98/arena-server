import { refresh, retry, terminate } from '#lib/features/admin/tournaments/actions.server.js';
import { tournamentsLoad } from '#lib/features/admin/tournaments/load.server.js';
import type { Actions, PageServerLoad } from './$types';

export const prerender = false;

export const load: PageServerLoad = (event) => tournamentsLoad(event);

export const actions: Actions = { retry, refresh, terminate };
