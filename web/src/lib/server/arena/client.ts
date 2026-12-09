import { readArenaApiConfig } from './config.ts';
import { ArenaApiError, ArenaSchemaError } from './errors.ts';
import { ArenaLane } from './lane.ts';
import {
	boardSchema,
	feedPageSchema,
	GAME_ID,
	itemKey,
	parseArenaGame,
	parseBoardRow,
	parseRatingRow,
	type ArenaBoardRow,
	type ArenaRatingRow
} from './schemas.ts';
import { PERFS, type ArenaGame, type PerfCode } from './types.ts';

// The typed arena REST client. Only `server/sync` jobs and audited admin actions use it (the
// arena boundary, AGENTS.md); pages and loads read the SQLite mirror.

export const FEED_PAGE_LIMIT = 200;

/** Per call: the job's abort signal and its `429` pause counter. */
export interface CallOptions {
	signal?: AbortSignal;
	pauses?: { ms: number };
}

/** A feed item: a validated game, or what could be read of a bad one and why it failed. */
export type FeedItem =
	| { ok: true; game: ArenaGame }
	| { ok: false; id: string | null; seq: number | null; reason: string };

export interface FeedPage {
	items: FeedItem[];
	nextSeq: number;
}

export interface ArenaBoard {
	perf: string;
	updatedMs: number;
	minGames: number;
	maxRd: number;
	activeDays: number;
	rows: ArenaBoardRow[];
	/** Rows that failed validation and were left out. */
	invalid: number;
}

export interface ArenaClient {
	/** Archived games after `afterSeq` in commit order, with moves and clocks (`moves=1`). */
	feed(afterSeq: number, limit: number, options?: CallOptions): Promise<FeedPage>;
	/** A player's rating in one perf; `null` when arena has no row (`404`). */
	rating(user: number, perf: PerfCode, options?: CallOptions): Promise<ArenaRatingRow | null>;
	leaderboard(perf: PerfCode, limit: number, options?: CallOptions): Promise<ArenaBoard>;
	/** One archived game (the admin's retry of a rejected feed item). */
	game(id: string, options?: CallOptions): Promise<ArenaGame>;
}

const FEED = '/api/v1/feed';
const RATING = '/api/v1/users/{user}/rating/{perf}';
const LEADERBOARD = '/api/v1/leaderboard/{perf}';
const GAME = '/api/v1/games/{id}';

const userSegment = (user: number): string => {
	if (!Number.isSafeInteger(user) || user < 1) throw new RangeError('not a user id');
	return String(user);
};

export function createArenaClient(lane: ArenaLane): ArenaClient {
	return {
		async feed(afterSeq, limit, options = {}) {
			const { body } = await lane.request({
				template: FEED,
				path: FEED,
				query: { after_seq: String(afterSeq), limit: String(limit), moves: '1' },
				...options
			});
			const page = feedPageSchema.safeParse(body);
			if (!page.success) throw new ArenaSchemaError(FEED, 'not a feed page');
			const items = page.data.games.map((item): FeedItem => {
				const parsed = parseArenaGame(item);
				return parsed.ok
					? { ok: true, game: parsed.value }
					: { ok: false, ...itemKey(item), reason: parsed.reason };
			});
			return { items, nextSeq: page.data.next_seq };
		},

		async rating(user, perf, options = {}) {
			try {
				const { body } = await lane.request({
					template: RATING,
					path: `/api/v1/users/${userSegment(user)}/rating/${perf}`,
					...options
				});
				const row = parseRatingRow(body);
				if (!row.ok) throw new ArenaSchemaError(RATING, row.reason);
				if (row.value.user !== user || row.value.perf !== perf) {
					throw new ArenaSchemaError(RATING, 'answer is for another user or perf');
				}
				return row.value;
			} catch (error) {
				if (error instanceof ArenaApiError && error.code === 'not-found') return null;
				throw error;
			}
		},

		async leaderboard(perf, limit, options = {}) {
			const { body } = await lane.request({
				template: LEADERBOARD,
				path: `/api/v1/leaderboard/${perf}`,
				query: { limit: String(limit) },
				...options
			});
			const board = boardSchema.safeParse(body);
			if (!board.success) throw new ArenaSchemaError(LEADERBOARD, 'not a leaderboard');
			if (board.data.perf !== PERFS[perf]) {
				throw new ArenaSchemaError(LEADERBOARD, 'answer is for another perf');
			}
			const rows: ArenaBoardRow[] = [];
			const ranks = new Set<number>();
			let invalid = 0;
			for (const item of board.data.players) {
				const row = parseBoardRow(item);
				if (row.ok && !ranks.has(row.value.rank)) {
					ranks.add(row.value.rank);
					rows.push(row.value);
				} else invalid++;
			}
			return {
				perf: board.data.perf,
				updatedMs: board.data.updated_ms,
				minGames: board.data.min_games,
				maxRd: board.data.max_rd,
				activeDays: board.data.active_days,
				rows,
				invalid
			};
		},

		async game(id, options = {}) {
			if (!GAME_ID.test(id)) throw new RangeError('not a game id');
			const { body } = await lane.request({
				template: GAME,
				path: `/api/v1/games/${id}`,
				...options
			});
			const parsed = parseArenaGame(body);
			if (!parsed.ok) throw new ArenaSchemaError(GAME, parsed.reason);
			return parsed.value;
		}
	};
}

let current: ArenaClient | undefined;

/**
 * The process's client over its one lane, built on first use from `ARENA_API_URL` and
 * `ARENA_API_KEY_FILE` (the key is read once). Throws `ArenaConfigError` while they are unset or
 * unusable, so a job fails with that message instead of calling anything.
 */
export function arenaClient(): ArenaClient {
	current ??= createArenaClient(new ArenaLane({ config: readArenaApiConfig() }));
	return current;
}
