import { eq, sql } from 'drizzle-orm';
import { season, seasonLive, seasonStanding } from '../db/schema.ts';
import { displayPoints, type LiveProjection, type Standings } from '../season/index.ts';
import type { Conn } from '../sync/state.ts';

const INSERT_CHUNK = 400;
/** Rows of the live projection kept in `season_live`; the endpoint pages inside them. */
export const LIVE_ROWS_CAP = 200;

/**
 * Replaces the official rows of one season (delete, then insert) and bumps `season.standings_rev`:
 * every write of the standings, whoever makes it, moves the revision, so a recompute that loaded an
 * older one can tell that its numbers are stale. The caller wraps it in the transaction that also
 * consumes the recompute flags, so readers see the old or the new table, never a mix.
 */
export function storeStandings(
	conn: Conn,
	seasonId: string,
	standings: Standings,
	computedAt: number
): number {
	conn.update(season)
		.set({ standingsRev: sql`${season.standingsRev} + 1` })
		.where(eq(season.id, seasonId))
		.run();
	conn.delete(seasonStanding).where(eq(seasonStanding.seasonId, seasonId)).run();
	const rows = standings.rows.map((row) => ({
		seasonId,
		userId: row.userId,
		points: displayPoints(row.pointsNum, standings.pointsDen),
		breakdown: [...row.breakdown],
		rank: row.rank,
		computedAt
	}));
	for (let i = 0; i < rows.length; i += INSERT_CHUNK) {
		conn.insert(seasonStanding)
			.values(rows.slice(i, i + INSERT_CHUNK))
			.run();
	}
	return rows.length;
}

export interface LiveRow {
	rank: number;
	userId: string;
	officialRank: number | null;
	officialPointsNum: number;
	pointsIfEndedNowNum: number;
	provisionalDeltaNum: number;
	countedCount: number;
	/** The points include a running (or not yet final) tournament. */
	provisional: boolean;
}

/** What `season_live.payload` holds; numerators are exact over `pointsDen`. */
export interface LivePayload {
	seasonId: string;
	computedAt: number;
	/** Newest mirror write of a running tournament behind these numbers, null when none runs. */
	sourceAt: number | null;
	pointsDen: number;
	provisionalTournamentIds: string[];
	/** Rows of the whole projection; `rows` holds the first `LIVE_ROWS_CAP`. */
	total: number;
	rows: LiveRow[];
}

export function livePayload(
	seasonId: string,
	projection: LiveProjection,
	computedAt: number,
	sourceAt: number | null
): LivePayload {
	return {
		seasonId,
		computedAt,
		sourceAt,
		pointsDen: projection.pointsDen,
		provisionalTournamentIds: [...projection.provisionalTournamentIds],
		total: projection.rows.length,
		rows: projection.rows.slice(0, LIVE_ROWS_CAP).map((r) => ({
			rank: r.rank,
			userId: r.userId,
			officialRank: r.officialRank,
			officialPointsNum: r.officialPointsNum,
			pointsIfEndedNowNum: r.pointsIfEndedNowNum,
			provisionalDeltaNum: r.provisionalDeltaNum,
			countedCount: r.countedCount,
			provisional: r.breakdown.some((b) => b.provisional && b.counted)
		}))
	};
}

/** The only table the projection ever writes: never `season_standing`. */
export function storeLive(conn: Conn, payload: LivePayload): void {
	conn.insert(seasonLive)
		.values({ seasonId: payload.seasonId, payload, computedAt: payload.computedAt })
		.onConflictDoUpdate({
			target: seasonLive.seasonId,
			set: { payload, computedAt: payload.computedAt }
		})
		.run();
}
