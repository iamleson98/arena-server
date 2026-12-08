import { reviewIndexLoad } from '#lib/features/admin/review/load.server.js';
import type { PageServerLoad } from './$types';

export const prerender = false;

export const load: PageServerLoad = (event) => reviewIndexLoad(event);
