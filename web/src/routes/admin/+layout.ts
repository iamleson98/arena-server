import { loadDictionary } from '#lib/i18n/index.js';
import type { LayoutLoad } from './$types';

// The console picks its own language (`?lang=`), so it loads the public strings of that language
// too (the shell uses them), plus the console's own: a separate download only /admin needs.
export const load: LayoutLoad = async ({ data }) => {
	await Promise.all([loadDictionary(data.lang, 'public'), loadDictionary(data.lang, 'admin')]);
	return data;
};
