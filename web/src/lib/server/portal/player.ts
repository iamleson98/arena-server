import { and, asc, desc, eq, isNull } from 'drizzle-orm';
import { ARENA_FEED_JOB, PERF_CODES, perfName } from '../arena/types.ts';
import { NAME_MAX_CHARS, nameKey, normaliseName } from '../auth/names.ts';
import type { Db } from '../db/connection.ts';
import { playerRating, season, trophy, user } from '../db/schema.ts';
import { displayNames, mirrorHealth } from './common.ts';
import type { PlayerGameView, PlayerModel, RatingHistory, TrophyView } from './types.ts';

/** Games per page of a profile. */
export const PLAYER_GAMES_PAGE = 20;
/** Rating history points per perf: the newest ones. */
export const HISTORY_POINTS = 200;

const CURSOR = /^(\d{1,15})\.([0-9A-Za-z]{8})$/;

/** A game list cursor `<end_ms>.<id>`: the last game of the page before. */
export interface GamesCursor {
	endMs: number;
	id: string;
}

export function parseCursor(value: string | null): GamesCursor | null {
	const match = value === null ? null : CURSOR.exec(value);
	return match ? { endMs: Number(match[1]), id: match[2]! } : null;
}

export const cursorOf = (game: { endMs: number; id: string }): string => `${game.endMs}.${game.id}`;

function outcomeOf(result: string, color: 'w' | 'b'): PlayerGameView['outcome'] {
	if (result === '1/2-1/2') return 'draw';
	if (result === '1-0') return color === 'w' ? 'win' : 'loss';
	if (result === '0-1') return color === 'b' ? 'win' : 'loss';
	return 'none';
}

interface GameListRow {
	id: string;
	endMs: number;
	color: 'w' | 'b';
	opponentId: number;
	perf: number;
	rated: number;
	ratingAfter: number | null;
	init: number;
	inc: number;
	status: string;
	result: string;
	delta: number | null;
}

/** Listed games older than the cursor, newest first; one more than a page to tell if more follow. */
function gamePage(db: Db, userId: number, before: GamesCursor | null): GameListRow[] {
	const cursor = before ?? { endMs: Number.MAX_SAFE_INTEGER, id: '\uffff' };
	return db.$client
		.prepare(
			`SELECT s.game_id AS id, s.end_ms AS endMs, s.color, s.opponent_id AS opponentId,
			        s.perf, s.rated, s.rating_after AS ratingAfter, g.init_cs AS init,
			        g.inc_cs AS inc, g.status, g.result,
			        CASE s.color WHEN 'w' THEN g.w_delta ELSE g.b_delta END AS delta
			 FROM game_side s JOIN game g ON g.id = s.game_id
			 WHERE s.user_id = ? AND s.listed = 1 AND (s.end_ms, s.game_id) < (?, ?)
			 ORDER BY s.end_ms DESC, s.game_id DESC LIMIT ?`
		)
		.all(userId, cursor.endMs, cursor.id, PLAYER_GAMES_PAGE + 1) as GameListRow[];
}

function historyOf(db: Db, userId: number): RatingHistory[] {
	const points = db.$client.prepare(
		`SELECT end_ms AS endMs, rating_after AS rating FROM game_side
		 WHERE user_id = ? AND perf = ? AND rating_after IS NOT NULL
		 ORDER BY end_ms DESC LIMIT ?`
	);
	return PERF_CODES.flatMap((code) => {
		const rows = points.all(userId, code, HISTORY_POINTS) as {
			endMs: number;
			rating: number;
		}[];
		return rows.length === 0 ? [] : [{ perf: perfName(code)!, points: rows.reverse() }];
	});
}

function hasListedGame(db: Db, userId: number): boolean {
	return (
		db.$client
			.prepare('SELECT 1 FROM game_side WHERE user_id = ? AND listed = 1 LIMIT 1')
			.get(userId) !== undefined
	);
}

export type PlayerLookup =
	| { kind: 'found'; player: PlayerModel }
	/** The name matched a different spelling: the canonical display name. */
	| { kind: 'moved'; name: string }
	| { kind: 'missing' };

/**
 * The public profile of a player by display name, any case or look-alike spelling. Disabled
 * accounts and players with neither a listed game nor a trophy have none, so a profile never
 * reveals an exclusion. Reads the arena mirror only.
 */
export function getPlayer(
	db: Db,
	name: string,
	options: { before?: string | null } = {},
	now: number = Date.now()
): PlayerLookup {
	const wanted = normaliseName(name);
	if (wanted === '' || [...wanted].length > NAME_MAX_CHARS) return { kind: 'missing' };
	const found = db
		.select({ id: user.id, displayName: user.displayName, disabled: user.disabled })
		.from(user)
		.where(eq(user.nameKey, nameKey(wanted)))
		.get();
	if (!found || found.disabled) return { kind: 'missing' };

	const trophies: TrophyView[] = db
		.select({
			seasonId: trophy.seasonId,
			seasonName: season.name,
			rank: trophy.rank,
			shared: trophy.shared,
			awardedAt: trophy.awardedAt
		})
		.from(trophy)
		.innerJoin(season, eq(season.id, trophy.seasonId))
		.where(and(eq(trophy.userId, found.id), isNull(trophy.revokedAt)))
		.orderBy(desc(trophy.awardedAt), asc(trophy.rank))
		.all();
	if (trophies.length === 0 && !hasListedGame(db, found.id)) return { kind: 'missing' };
	if (name !== found.displayName) return { kind: 'moved', name: found.displayName };

	const before = parseCursor(options.before ?? null);
	const rows = gamePage(db, found.id, before);
	const shown = rows.slice(0, PLAYER_GAMES_PAGE);
	const names = displayNames(
		db,
		shown.map((r) => r.opponentId)
	);
	const games: PlayerGameView[] = shown.map((r) => ({
		id: r.id,
		endMs: r.endMs,
		color: r.color,
		opponent: names.get(r.opponentId) ?? null,
		perf: perfName(r.perf) ?? null,
		rated: r.rated === 1,
		init: r.init,
		inc: r.inc,
		status: r.status,
		outcome: outcomeOf(r.result, r.color),
		ratingAfter: r.ratingAfter,
		delta: r.ratingAfter === null ? null : r.delta
	}));
	const ratings = db
		.select()
		.from(playerRating)
		.where(eq(playerRating.userId, found.id))
		.orderBy(asc(playerRating.perf))
		.all()
		.flatMap((r) => {
			const perf = perfName(r.perf);
			return perf
				? [
						{
							perf,
							rating: r.rating,
							rd: r.rd,
							provisional: r.provisional,
							games: r.games,
							lastMs: r.lastMs
						}
					]
				: [];
		});
	return {
		kind: 'found',
		player: {
			serverNow: now,
			name: found.displayName,
			ratings,
			history: historyOf(db, found.id),
			games,
			nextBefore: rows.length > PLAYER_GAMES_PAGE ? cursorOf(shown.at(-1)!) : null,
			paged: before !== null,
			trophies,
			mirror: mirrorHealth(db, ARENA_FEED_JOB, now)
		}
	};
}
