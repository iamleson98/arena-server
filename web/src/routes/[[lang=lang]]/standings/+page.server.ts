import { db } from '#lib/server/db/index.js';
import { getStandings } from '#lib/server/portal/index.js';
import {
	LIVE_WINDOW,
	STANDINGS_PAGE_SIZE,
	liveTabRows,
	parseStandingsQuery
} from '#lib/features/standings/query.js';
import type { PageServerLoad } from './$types';

// Anonymous and cacheable: the address is the whole state (tab, band, search, page); the player's
// own row is highlighted in the browser.
export const load: PageServerLoad = ({ url }) => {
	const now = Date.now();
	const database = db();
	let query = parseStandingsQuery(url.searchParams);
	if (query.tab === 'bands' && query.band === null) {
		// The bands tab always shows one band: the first one that has players.
		const probe = getStandings(database, { pageSize: 1 }, now);
		const first = probe.bands.find((b) => b.count > 0) ?? probe.bands[0];
		query = { ...query, band: first?.key ?? null };
	}
	const live = query.tab === 'live';
	const model = getStandings(
		database,
		{
			band: query.band ?? undefined,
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
