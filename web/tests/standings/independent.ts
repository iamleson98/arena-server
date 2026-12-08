import type { Db } from '../../src/lib/server/db/connection.ts';
import { CONFIG, TABLE } from './world.ts';

export interface Reference {
	userId: string;
	points: number;
}

interface RawResult {
	tournament_id: string;
	user_id: string;
	lichess_rank: number;
}

/**
 * Standings recomputed from the raw rows with plain SQL and arithmetic, sharing no code with the
 * season module: arenas only, one per week, so no weekly cap, best-N or swiss weight applies.
 */
export function independentStandings(db: Db, seasonId: string): Reference[] {
	const sql = db.$client;
	const status = new Map(
		(
			sql
				.prepare(
					`SELECT p.user_id AS id, p.status AS status, u.tos_violation AS tos, u.disabled AS dis
					 FROM season_participant p JOIN user u ON u.lichess_id = p.user_id WHERE p.season_id = ?`
				)
				.all(seasonId) as { id: string; status: string; tos: number; dis: number }[]
		).map((p) => [p.id, p])
	);
	const tournaments = sql
		.prepare(
			`SELECT id FROM tournament WHERE season_id = ? AND created_by_portal = 1 AND status = 'finished'
			 AND starts_at < (SELECT ends_at FROM season WHERE id = ?)`
		)
		.all(seasonId, seasonId) as { id: string }[];
	const total = new Map<string, number>();
	for (const t of tournaments) {
		const rows = sql
			.prepare(
				'SELECT tournament_id, user_id, lichess_rank FROM tournament_result WHERE tournament_id = ? AND final = 1 ORDER BY lichess_rank, user_id'
			)
			.all(t.id) as RawResult[];
		const field = rows.filter((r) =>
			['active', 'dq', 'removed'].includes(status.get(r.user_id)?.status ?? '')
		).length;
		if (field < CONFIG.minField) continue;
		const scale = Math.min(1, field / CONFIG.fieldScaleK);
		let rank = 0;
		for (const r of rows) {
			const p = status.get(r.user_id);
			if (!p || p.status !== 'active' || p.tos || p.dis) continue;
			rank += 1;
			total.set(r.user_id, (total.get(r.user_id) ?? 0) + (TABLE[rank - 1] ?? 1) * scale);
		}
	}
	return [...total]
		.map(([userId, points]) => ({ userId, points }))
		.sort((a, b) => b.points - a.points || (a.userId < b.userId ? -1 : 1));
}
