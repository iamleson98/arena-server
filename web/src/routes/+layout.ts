import { loadDictionary } from '#lib/i18n/index.js';
import type { LayoutLoad } from './$types';

// The browser downloads the dictionary of the page's language only; the server has both.
export const load: LayoutLoad = async ({ data }) => {
	await loadDictionary(data.lang);
	return data;
};
