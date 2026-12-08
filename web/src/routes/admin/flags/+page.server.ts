import { confirm, dismiss } from '#lib/features/admin/flags/actions.server.js';
import { flagsLoad } from '#lib/features/admin/flags/load.server.js';
import type { Actions, PageServerLoad } from './$types';

export const prerender = false;

export const load: PageServerLoad = (event) => flagsLoad(event);

export const actions: Actions = { confirm, dismiss };
