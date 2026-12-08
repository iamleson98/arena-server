import { error } from '@sveltejs/kit';
import { dev } from '$app/env';
import type { PageLoad } from './$types';

// Development-only check that sui is wired (button, input, form); absent from production.
export const load: PageLoad = () => {
	if (!dev) error(404);
};
