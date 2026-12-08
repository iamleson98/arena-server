import { db } from '#lib/server/db/index.js';
import { getStandings } from '#lib/server/portal/index.js';
import {
	LIVE_WINDOW,
	STANDINGS_PAGE_SIZE,
	liveTabRows,
	parseStandingsQuery
} from '#lib/features/standings/query.js';
import type { PageServerLoad } from './$types';

// Anonymous and cacheable: the address is the whole state (tab, search, page); the player's
// own row is highlighted in the browser.
export const load: PageServerLoad = ({ url }) => {
	const now = Date.now();
	const database = db();
	const query = parseStandingsQuery(url.searchParams);
	const live = query.tab === 'live';
	const model = getStandings(
		database,
		{
			q: query.q,
			page: live ? 1 : query.page,
			pageSize: live ? LIVE_WINDOW : STANDINGS_PAGE_SIZE
		},
		now
	);
	const rows = live ? liveTabRows(model.rows, query.page) : model.rows;
	return {
		standings: {
			...model,
			rows,
			paging: live
				? { page: query.page, pageSize: STANDINGS_PAGE_SIZE, total: model.paging.total }
				: model.paging
		},
		query
	};
};
