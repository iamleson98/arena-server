import { accept, join, recheck } from '#lib/features/account/actions.server.js';
import { parseRules } from '#lib/features/rules/markdown.js';
import { DEFAULT_LOCALE, isLocale } from '#lib/i18n/locales.js';
import { db } from '#lib/server/db/index.js';
import { getRules, getSeasonBanner } from '#lib/server/portal/index.js';
import type { Actions, PageServerLoad } from './$types';

// The page is anonymous and cacheable: public season facts and the Official Rules in force.
// Who the visitor is comes from `/api/me/participation` in the browser.
export const load: PageServerLoad = ({ params }) => {
	const now = Date.now();
	const locale = isLocale(params.lang) ? params.lang : DEFAULT_LOCALE;
	const { season } = getSeasonBanner(db(), now);
	const { current } = getRules(db(), undefined, now);
	return {
		seasonName: season?.name ?? null,
		rules: current && {
			version: current.version,
			effectiveAt: current.effectiveAt,
			blocks: parseRules(locale === 'en' ? current.textEn : current.textVi)
		}
	};
};

export const actions: Actions = { join, accept, recheck };
