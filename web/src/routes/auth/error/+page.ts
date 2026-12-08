import { loadDictionary } from '#lib/i18n/index.js';
import type { PageLoad } from './$types';

// The page sits outside the language routes (it answers `/auth/*` redirects), so it shows both
// languages: the browser needs the English strings as well.
export const load: PageLoad = async ({ data }) => {
	await loadDictionary('en');
	return data;
};
