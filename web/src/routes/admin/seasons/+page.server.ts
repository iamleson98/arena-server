import { listLoad } from '#lib/features/admin/seasons/load.server.js';
import type { PageServerLoad } from './$types';

export const prerender = false;

export const load: PageServerLoad = (event) => listLoad(event);
