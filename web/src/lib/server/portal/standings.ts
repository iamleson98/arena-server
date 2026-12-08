import { nameKey } from '../auth/names.ts';
import type { Db } from '../db/connection.ts';
import type { SeasonRow } from '../standings/loader.ts';
import type { BreakdownEntry } from '../season/index.ts';
import { dataAge, pageOf, pagingOf, pickSeason, seasonSummary } from './common.ts';
import { memo } from './memo.ts';
import { liveOf, pointsDenOf, seasonVersion } from './ranking.ts';
import type { StandingsModel, StandingsRow } from './types.ts';

export interface StandingsQuery {
	/** Defaults to the season the site is about. */
	seasonId?: string;
	/** Case-insensitive part of a display name. */
	q?: string;
	page?: number;
	/** At most 100. */
	pageSize?: number;
}

interface Raw {
	user_id: number;
	display_name: string;
	rank: number;
	points: number;
	breakdown: string;
}

const BEST_RANKS = 8;
const Q_MAX = 40;

const FILTERS = `st.season_id = @season AND (@q = '' OR instr(u.name_key, @q) > 0)`;
const JOINS = `FROM season_standing st JOIN user u ON u.id = st.user_id`;

const prepareStandingsQueries = (db: Db) => ({
	total: db.$client.prepare<{ season: string; q: string }, { n: number }>(
		`SELECT count(*) AS n ${JOINS} WHERE ${FILTERS}`
	),
	page: db.$client.prepare<{ season: string; q: string; limit: number; offset: number }, Raw>(
		`SELECT st.user_id, u.display_name, st.rank, st.points, st.breakdown
		${JOINS}
		WHERE ${FILTERS}
		ORDER BY st.rank, st.user_id
		LIMIT @limit OFFSET @offset`
	)
});
const standingsQueries = new WeakMap<Db, ReturnType<typeof prepareStandingsQueries>>();

/** How long the unfiltered first page serves every request (the page most visitors open). */
export const STANDINGS_MEMO_TTL_MS = 1000;

/**
 * The official standings (finished, finalised tournaments) of a season, paged, with the live
 * projection as extra columns. Reads `season_standing` through its rank index with statements
 * prepared once per database. The unfiltered first page is memoised for a second and keyed by the
 * season's version; `serverNow` is the request's own.
 */
export function getStandings(
	db: Db,
	query: StandingsQuery = {},
	now: number = Date.now()
): StandingsModel {
	const q = nameKey((query.q ?? '').trim()).slice(0, Q_MAX);
	const window = pageOf(query.page, query.pageSize);
	const row = pickSeason(db, query.seasonId);
	if (q !== '' || window.page !== 1) return buildStandings(db, row, q, window, now);
	const model = memo(
		db,
		'standings',
		`${seasonVersion(db, row)}:${window.pageSize}`,
		() => buildStandings(db, row, q, window, now),
		{ now, ttlMs: STANDINGS_MEMO_TTL_MS }
	);
	return { ...model, serverNow: now };
}

function buildStandings(
	db: Db,
	row: SeasonRow | undefined,
	q: string,
	window: ReturnType<typeof pageOf>,
	now: number
): StandingsModel {
	if (!row) {
		return {
			serverNow: now,
			season: null,
			pointsDen: null,
			rows: [],
			q,
			paging: pagingOf(window, 0),
			live: null,
			data: dataAge(db, now, null)
		};
	}
	const live = liveOf(db, row);
	const den = pointsDenOf(row, live);
	let queries = standingsQueries.get(db);
	if (!queries) {
		queries = prepareStandingsQueries(db);
		standingsQueries.set(db, queries);
	}
	const params = { season: row.id, q };
	const total = queries.total.get(params)?.n ?? 0;
	const raw = queries.page.all({ ...params, limit: window.pageSize, offset: window.offset });
	const projected = new Map((live?.rows ?? []).map((r) => [r.userId, r]));
	const rows: StandingsRow[] = raw.map((r) => {
		const counted = (JSON.parse(r.breakdown) as BreakdownEntry[]).filter(
			(b) => b.counted && b.rank !== null
		);
		const projection = projected.get(r.user_id);
		return {
			name: r.display_name,
			rank: r.rank,
			pointsNum: Math.round(r.points * den),
			points: r.points,
			countedCount: counted.length,
			firstPlaces: counted.filter((b) => b.rank === 1).length,
			podiums: counted.filter((b) => (b.rank ?? 99) <= 3).length,
			bestRanks: counted
				.map((b) => b.rank as number)
				.sort((a, b) => a - b)
				.slice(0, BEST_RANKS),
			projection: projection
				? {
						rank: projection.rank,
						pointsIfEndedNowNum: projection.pointsIfEndedNowNum,
						pointsIfEndedNow: projection.pointsIfEndedNowNum / den,
						provisionalDeltaNum: projection.provisionalDeltaNum,
						provisional: projection.provisional
					}
				: null
		};
	});
	return {
		serverNow: now,
		season: seasonSummary(row),
		pointsDen: den,
		rows,
		q,
		paging: pagingOf(window, total),
		live: live
			? {
					computedAt: live.computedAt,
					provisionalTournamentIds: live.provisionalTournamentIds
				}
			: null,
		data: dataAge(db, now, row.id)
	};
}
