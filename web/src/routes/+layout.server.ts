import { DEFAULT_LOCALE, isLocale } from '#lib/i18n/locales.js';
import { db } from '#lib/server/db/index.js';
import { listActive } from '#lib/server/participation/announcements.js';
import { getSeasonBanner } from '#lib/server/portal/index.js';
import type { LayoutServerLoad } from './$types';

// The language of a page is its URL: no prefix is Vietnamese, `/en/...` English. The shell data
// (season chip, announcement) is public and identical for everyone, so pages stay cacheable.
export const load: LayoutServerLoad = ({ params }) => {
	const now = Date.now();
	return {
		lang: isLocale(params.lang) ? params.lang : DEFAULT_LOCALE,
		shell: {
			banner: getSeasonBanner(db(), now),
			announcement: listActive(db(), now)[0] ?? null
		}
	};
};
