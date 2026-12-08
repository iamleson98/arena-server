import { outlineOf, parseRules } from '#lib/features/rules/markdown.js';
import { DEFAULT_LOCALE, isLocale } from '#lib/i18n/locales.js';
import { db } from '#lib/server/db/index.js';
import { getRules } from '#lib/server/portal/index.js';
import type { PageServerLoad } from './$types';

const VERSION = /^v\d{1,6}$/;

// Public and cacheable: the Official Rules in force (or a past version named in `?v=`), rendered
// from the stored text by the safe subset parser; the page never builds HTML from it.
export const load: PageServerLoad = ({ params, url }) => {
	const locale = isLocale(params.lang) ? params.lang : DEFAULT_LOCALE;
	const asked = url.searchParams.get('v');
	const model = getRules(db(), asked !== null && VERSION.test(asked) ? asked : undefined);
	const chosen = model.selected ?? model.current;
	const blocks = chosen ? parseRules(locale === 'en' ? chosen.textEn : chosen.textVi) : [];
	return {
		current: model.current?.version ?? null,
		selected: chosen && {
			version: chosen.version,
			effectiveAt: chosen.effectiveAt,
			material: chosen.material
		},
		unknownVersion: asked !== null && model.selected === null && model.current !== null,
		blocks,
		outline: outlineOf(blocks),
		versions: model.versions
	};
};
