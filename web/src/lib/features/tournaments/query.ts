import type { TournamentPhase } from '#lib/server/portal/types.js';

// The tournaments page keeps its tab, filters and page in the address.

export const TOURNAMENT_TABS = [
	'upcoming',
	'running',
	'finished'
] as const satisfies readonly TournamentPhase[];
export type TournamentTab = (typeof TOURNAMENT_TABS)[number];
export const TOURNAMENT_PAGE_SIZE = 12;

export interface TournamentsQuery {
	tab: TournamentTab;
	perf: string | null;
	kind: 'arena' | 'swiss' | null;
	page: number;
}

const PERF = /^[A-Za-z]{3,16}$/;

/** `defaultTab` is used when the address names none (running when something runs, else upcoming). */
export function parseTournamentsQuery(
	params: URLSearchParams,
	defaultTab: TournamentTab = 'upcoming'
): TournamentsQuery {
	const tab = TOURNAMENT_TABS.find((t) => t === params.get('tab')) ?? defaultTab;
	const perfRaw = params.get('perf');
	const kindRaw = params.get('kind');
	return {
		tab,
		perf: perfRaw && PERF.test(perfRaw) ? perfRaw : null,
		kind: kindRaw === 'arena' || kindRaw === 'swiss' ? kindRaw : null,
		page: Math.min(1000, Math.max(1, Math.trunc(Number(params.get('page'))) || 1))
	};
}

export function tournamentsSearch(
	query: Partial<TournamentsQuery>,
	defaultTab: TournamentTab
): string {
	const params = new URLSearchParams();
	if (query.tab && query.tab !== defaultTab) params.set('tab', query.tab);
	if (query.perf) params.set('perf', query.perf);
	if (query.kind) params.set('kind', query.kind);
	if (query.page && query.page > 1) params.set('page', String(query.page));
	const text = params.toString();
	return text ? `?${text}` : '';
}
