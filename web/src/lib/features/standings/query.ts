import type { StandingsRow } from '#lib/server/portal/types.js';

// The standings page keeps its state in the address (tab, band, search, page), so every view is a
// shareable, cacheable URL. Parsing is tolerant: anything odd falls back to the default.

export const STANDINGS_TABS = ['overall', 'bands', 'live'] as const;
export type StandingsTab = (typeof STANDINGS_TABS)[number];

export const STANDINGS_PAGE_SIZE = 25;
/** The live tab reorders rows by the projection, so it reads the first 100 and pages locally. */
export const LIVE_WINDOW = 100;
const Q_MAX = 40;
const PAGE_MAX = 4000;

export interface StandingsQuery {
	tab: StandingsTab;
	/** Only meaningful on the bands tab. */
	band: string | null;
	q: string;
	page: number;
}

export function parseStandingsQuery(
	params: URLSearchParams,
	bands: readonly string[] | null = null
): StandingsQuery {
	const tab = STANDINGS_TABS.find((t) => t === params.get('tab')) ?? 'overall';
	const rawBand = params.get('band');
	const band =
		tab === 'bands' && rawBand && (bands === null || bands.includes(rawBand)) ? rawBand : null;
	const q = (params.get('q') ?? '').trim().slice(0, Q_MAX);
	const page = Math.min(PAGE_MAX, Math.max(1, Math.trunc(Number(params.get('page'))) || 1));
	return { tab, band, q, page };
}

/** The query as a search string (defaults left out); `page` resets when something else changes. */
export function standingsSearch(query: Partial<StandingsQuery>): string {
	const params = new URLSearchParams();
	if (query.tab && query.tab !== 'overall') params.set('tab', query.tab);
	if (query.tab === 'bands' && query.band) params.set('band', query.band);
	if (query.q) params.set('q', query.q);
	if (query.page && query.page > 1) params.set('page', String(query.page));
	const text = params.toString();
	return text ? `?${text}` : '';
}

/** The live tab: rows ordered by projected rank (players without one last), cut to one page. */
export function liveTabRows(
	rows: readonly StandingsRow[],
	page: number,
	pageSize: number = STANDINGS_PAGE_SIZE
): StandingsRow[] {
	const sorted = [...rows].sort(
		(a, b) =>
			(a.projection?.rank ?? Number.MAX_SAFE_INTEGER) -
				(b.projection?.rank ?? Number.MAX_SAFE_INTEGER) || a.rank - b.rank
	);
	return sorted.slice((page - 1) * pageSize, page * pageSize);
}

export const pageCount = (total: number, pageSize: number): number =>
	Math.max(1, Math.ceil(total / pageSize));

/** What a row shows for a tab: its rank, points and the change against the official rank. */
export function rowFor(row: StandingsRow, tab: StandingsTab, den: number) {
	if (tab === 'live' && row.projection) {
		return {
			rank: row.projection.rank,
			points: row.projection.pointsIfEndedNowNum / den,
			delta: row.rank - row.projection.rank,
			provisional: row.projection.provisional
		};
	}
	return {
		rank: tab === 'bands' && row.bandRank !== null ? row.bandRank : row.rank,
		points: row.points,
		delta: row.projection ? row.rank - row.projection.rank : null,
		provisional: false
	};
}
