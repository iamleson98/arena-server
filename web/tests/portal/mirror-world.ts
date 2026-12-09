import {
	UNLISTED_STATUSES,
	type ArenaStatus,
	type PerfCode
} from '../../src/lib/server/arena/types.ts';
import type { Db } from '../../src/lib/server/db/connection.ts';
import { game, gameSide, leaderboardEntry, playerRating } from '../../src/lib/server/db/schema.ts';

// Arena mirror rows as the feed and rating jobs write them, for tests, the demo seed and the
// load measurement. Every game is legal chess, so the replay derives its SAN.

/** Short legal games (UCI), by how they end. */
export const OPENINGS = [
	'e2e4 e7e5 g1f3 b8c6 f1b5 a7a6 b5a4 g8f6 e1g1 f8e7',
	'd2d4 d7d5 c2c4 e7e6 b1c3 g8f6 c1g5 f8e7',
	'e2e4 c7c5 g1f3 d7d6 d2d4 c5d4 f3d4 g8f6 b1c3 a7a6',
	'f2f3 e7e5 g2g4 d8h4'
] as const;

export interface MirrorGame {
	id: string;
	seq: number;
	white: number;
	black: number;
	perf?: PerfCode;
	rated?: boolean;
	/** Initial time and increment, centiseconds. */
	init?: number;
	inc?: number;
	endMs: number;
	status?: ArenaStatus;
	result?: '1-0' | '0-1' | '1/2-1/2' | '*';
	moves?: string;
	/** Rating before and change per side; omitted: unrated. */
	rating?: { w: [before: number, delta: number]; b: [before: number, delta: number] };
}

/** Each mover loses a few seconds a move, from the initial time. */
export function clocksOf(plies: number, init: number, inc: number): number[] {
	return Array.from({ length: plies }, (_, i) =>
		Math.max(0, init - (Math.floor(i / 2) + 1) * 300 + inc)
	);
}

/** Inserts one game and its two sides, as the feed job does. */
export function addMirrorGame(db: Db, g: MirrorGame): void {
	const moves = g.moves ?? OPENINGS[0];
	const plies = moves === '' ? 0 : moves.split(' ').length;
	const init = g.init ?? 18_000;
	const inc = g.inc ?? 200;
	const status = g.status ?? 'resign';
	const rating = g.rating;
	const perf = g.perf ?? 3;
	const rated = g.rated ?? rating !== undefined;
	db.insert(game)
		.values({
			id: g.id,
			seq: g.seq,
			whiteId: g.white,
			blackId: g.black,
			initCs: init,
			incCs: inc,
			rated,
			perf,
			src: 0,
			startMs: g.endMs - 600_000,
			endMs: g.endMs,
			status,
			result: g.result ?? '1-0',
			plies,
			ratingState: rating ? 'applied' : 'unrated',
			wBefore: rating?.w[0] ?? null,
			wRd: rating ? 60 : null,
			wDelta: rating?.w[1] ?? null,
			bBefore: rating?.b[0] ?? null,
			bRd: rating ? 60 : null,
			bDelta: rating?.b[1] ?? null,
			moves,
			clk: clocksOf(plies, init, inc),
			mirroredAt: g.endMs
		})
		.run();
	const listed = !UNLISTED_STATUSES.includes(status);
	for (const [color, user, opponent, side] of [
		['w', g.white, g.black, rating?.w],
		['b', g.black, g.white, rating?.b]
	] as const) {
		db.insert(gameSide)
			.values({
				userId: user,
				gameId: g.id,
				color,
				opponentId: opponent,
				perf,
				rated,
				endMs: g.endMs,
				listed,
				ratingAfter: side ? side[0] + side[1] : null
			})
			.run();
	}
}

export function addRating(
	db: Db,
	userId: number,
	perf: PerfCode,
	rating: number,
	games: number,
	lastMs: number
): void {
	db.insert(playerRating)
		.values({
			userId,
			perf,
			rating,
			rd: 60,
			provisional: games < 10,
			games,
			lastMs,
			syncedAt: lastMs
		})
		.run();
}

export function addLeaderboard(
	db: Db,
	perf: PerfCode,
	rows: readonly { userId: number; rating: number; games: number; lastMs: number }[]
): void {
	rows.forEach((row, i) =>
		db
			.insert(leaderboardEntry)
			.values({ perf, rank: i + 1, rd: 50, ...row })
			.run()
	);
}
