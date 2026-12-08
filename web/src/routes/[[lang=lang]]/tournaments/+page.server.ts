import { db } from '#lib/server/db/index.js';
import { getTournamentList } from '#lib/server/portal/index.js';
import {
	TOURNAMENT_PAGE_SIZE,
	parseTournamentsQuery,
	type TournamentTab
} from '#lib/features/tournaments/query.js';
import type { PageServerLoad } from './$types';

// Anonymous and cacheable: tab, filters and page are in the address.
export const load: PageServerLoad = ({ url }) => {
	const now = Date.now();
	const database = db();
	const probe = getTournamentList(database, { status: 'running', pageSize: 1 }, now);
	const defaultTab: TournamentTab = probe.counts.running > 0 ? 'running' : 'upcoming';
	const query = parseTournamentsQuery(url.searchParams, defaultTab);
	const list = getTournamentList(
		database,
		{
			status: query.tab,
			perf: query.perf ?? undefined,
			kind: query.kind ?? undefined,
			page: query.page,
			pageSize: TOURNAMENT_PAGE_SIZE
		},
		now
	);
	return { list, query, defaultTab };
};
