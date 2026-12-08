import type { Db } from '../db/connection.ts';
import type { BreakdownEntry } from '../season/index.ts';
import { bandsOf, dataAge, pageOf, pagingOf, pickSeason, seasonSummary } from './common.ts';
import { liveOf, pointsDenOf } from './ranking.ts';
import type { BandView, StandingsModel, StandingsRow } from './types.ts';

export interface StandingsQuery {
	/** Defaults to the season the site is about. */
	seasonId?: string;
	/** Only this rating band; `bandRank` then ranks inside it (the overall rank is untouched). */
	band?: string;
	/** Case-insensitive part of a username. */
	q?: string;
	page?: number;
	/** At most 100. */
	pageSize?: number;
}

interface Raw {
	user_id: string;
	username: string;
	title: string | null;
	rank: number;
	points: number;
	band: string | null;
	band_rank: number;
	breakdown: string;
}

const BEST_RANKS = 8;
const Q_MAX = 40;

/**
 * The official standings (finished, finalised tournaments) of a season, paged, with the live
 * projection as extra columns and the band list. Band rank is a window over the official order,
 * the same result as `bandStandings`. Reads `season_standing` through its rank index.
 */
export function getStandings(
	db: Db,
	query: StandingsQuery = {},
	now: number = Date.now()
): StandingsModel {
	const row = pickSeason(db, query.seasonId);
	const q = (query.q ?? '').trim().toLowerCase().slice(0, Q_MAX);
	const band = query.band ?? null;
	const window = pageOf(query.page, query.pageSize);
	if (!row) {
		return {
			serverNow: now,
			season: null,
			pointsDen: null,
			rows: [],
			bands: [],
			band,
			q,
			paging: pagingOf(window, 0),
			live: null,
			data: dataAge(db, now, null)
		};
	}
	const live = liveOf(db, row);
	const den = pointsDenOf(row, live);
	const filters = `st.season_id = @season AND (@band IS NULL OR sp.band = @band)
		AND (@q = '' OR instr(lower(u.username), @q) > 0 OR instr(u.lichess_id, @q) > 0)`;
	const joins = `FROM season_standing st
		JOIN user u ON u.lichess_id = st.user_id
		LEFT JOIN season_participant sp ON sp.season_id = st.season_id AND sp.user_id = st.user_id`;
	const params = { season: row.id, band, q };
	const total = (
		db.$client.prepare(`SELECT count(*) AS n ${joins} WHERE ${filters}`).get(params) as {
			n: number;
		}
	).n;
	const raw = db.$client
		.prepare(
			`WITH ordered AS (
				SELECT st.user_id, st.rank, sp.band,
					row_number() OVER (PARTITION BY sp.band ORDER BY st.rank, st.user_id) AS band_rank
				FROM season_standing st
				LEFT JOIN season_participant sp ON sp.season_id = st.season_id AND sp.user_id = st.user_id
				WHERE st.season_id = @season
			)
			SELECT st.user_id, u.username, u.title, st.rank, st.points, o.band, o.band_rank, st.breakdown
			FROM season_standing st
			JOIN ordered o ON o.user_id = st.user_id
			JOIN user u ON u.lichess_id = st.user_id
			LEFT JOIN season_participant sp ON sp.season_id = st.season_id AND sp.user_id = st.user_id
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
			userId: r.user_id,
			username: r.username,
			title: r.title,
			rank: r.rank,
			bandRank: band === null ? null : r.band_rank,
			band: r.band,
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
	const sizes = new Map(
		(
			db.$client
				.prepare(
					`SELECT band, count(*) AS n FROM season_participant
					 WHERE season_id = ? AND status = 'active' GROUP BY band`
				)
				.all(row.id) as { band: string | null; n: number }[]
		).map((b) => [b.band, b.n])
	);
	const bands: BandView[] = bandsOf(row).map((b) => ({
		key: b.key,
		min: b.min,
		max: b.max,
		count: sizes.get(b.key) ?? 0
	}));
	return {
		serverNow: now,
		season: seasonSummary(row),
		pointsDen: den,
		rows,
		bands,
		band,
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
