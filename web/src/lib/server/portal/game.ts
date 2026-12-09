import { eq } from 'drizzle-orm';
import { isGameId } from '../../arena-client/protocol.ts';
import { toPgn } from '../../arena-client/pub.ts';
import { splitMoves, perfName, type GameRow } from '../arena/types.ts';
import type { Db } from '../db/connection.ts';
import { game } from '../db/schema.ts';
import { displayNames } from './common.ts';
import type { ReplayModel, ReplaySide } from './types.ts';

function sideOf(
	names: ReadonlyMap<number, string>,
	id: number,
	before: number | null,
	delta: number | null
): ReplaySide {
	return { name: names.get(id) ?? null, rating: before, delta };
}

function replayOf(db: Db, row: GameRow): ReplayModel {
	const names = displayNames(db, [row.whiteId, row.blackId]);
	return {
		id: row.id,
		moves: splitMoves(row.moves),
		clk: row.clk,
		init: row.initCs,
		inc: row.incCs,
		rated: row.rated,
		perf: perfName(row.perf) ?? null,
		status: row.status,
		result: row.result,
		startMs: row.startMs,
		endMs: row.endMs,
		white: sideOf(names, row.whiteId, row.wBefore, row.wDelta),
		black: sideOf(names, row.blackId, row.bBefore, row.bDelta)
	};
}

/** A finished game from the mirror, with portal names; null while arena still holds it. */
export function getMirroredGame(db: Db, id: string): ReplayModel | null {
	if (!isGameId(id)) return null;
	const row = db.select().from(game).where(eq(game.id, id)).get();
	return row ? replayOf(db, row) : null;
}

/** The mirrored game as PGN with `[%clk]` comments and portal names; null when not mirrored. */
export function getGamePgn(db: Db, id: string, site: string): string | null {
	const replay = getMirroredGame(db, id);
	if (!replay) return null;
	return toPgn(
		{
			id: replay.id,
			w: '',
			b: '',
			wn: replay.white.name ?? undefined,
			bn: replay.black.name ?? undefined,
			init: replay.init,
			inc: replay.inc,
			rated: replay.rated,
			perf_name: replay.perf ?? undefined,
			start_ms: replay.startMs,
			end_ms: replay.endMs,
			st: replay.status,
			res: replay.result,
			rating:
				replay.white.rating !== null && replay.black.rating !== null
					? {
							state: 'applied',
							w: {
								before: replay.white.rating,
								rd: 0,
								delta: replay.white.delta ?? 0
							},
							b: {
								before: replay.black.rating,
								rd: 0,
								delta: replay.black.delta ?? 0
							}
						}
					: { state: 'unrated' },
			moves: replay.moves.join(' '),
			clk: replay.clk
		},
		site
	);
}
