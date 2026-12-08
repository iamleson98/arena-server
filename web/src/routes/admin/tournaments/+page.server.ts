import { tournamentsLoad } from '#lib/features/admin/tournaments/load.server.js';
import type { PageServerLoad } from './$types';

export const prerender = false;

export const load: PageServerLoad = (event) => tournamentsLoad(event);
