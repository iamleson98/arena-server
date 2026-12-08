import { nameKey } from '../auth/names.ts';
import type { Db } from '../db/connection.ts';
import type { BreakdownEntry } from '../season/index.ts';
import { dataAge, pageOf, pagingOf, pickSeason, seasonSummary } from './common.ts';
import { liveOf, pointsDenOf } from './ranking.ts';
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

/**
 * The official standings (finished, finalised tournaments) of a season, paged, with the live
 * projection as extra columns. Reads `season_standing` through its rank index.
 */
export function getStandings(
	db: Db,
	query: StandingsQuery = {},
	now: number = Date.now()
): StandingsModel {
	const row = pickSeason(db, query.seasonId);
	const q = nameKey((query.q ?? '').trim()).slice(0, Q_MAX);
	const window = pageOf(query.page, query.pageSize);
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
	const filters = `st.season_id = @season AND (@q = '' OR instr(u.name_key, @q) > 0)`;
	const joins = `FROM season_standing st JOIN user u ON u.id = st.user_id`;
	const params = { season: row.id, q };
	const total = (
		db.$client.prepare(`SELECT count(*) AS n ${joins} WHERE ${filters}`).get(params) as {
			n: number;
		}
	).n;
	const raw = db.$client
		.prepare(
			`SELECT st.user_id, u.display_name, st.rank, st.points, st.breakdown
			${joins}
			WHERE ${filters}
			ORDER BY st.rank, st.user_id
			LIMIT @limit OFFSET @offset`
		)
		.all({ ...params, limit: window.pageSize, offset: window.offset }) as Raw[];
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
