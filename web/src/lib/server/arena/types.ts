import type {
	feedReject,
	game,
	gameSide,
	leaderboardEntry,
	playerRating,
	ratingDirty
} from '../db/schema.ts';

// The shared vocabulary of the arena mirror: the client and the sync jobs write it, the portal
// pages read it. Frozen for slice 2; arena's wire names are in `docs/PROTOCOL.md` §6.

/** Arena's perf codes and names (`crates/arena-server/src/lobby/tc.rs`). */
export const PERFS = {
	1: 'ultrabullet',
	2: 'bullet',
	3: 'blitz',
	4: 'rapid',
	5: 'classical'
} as const;
export type PerfCode = keyof typeof PERFS;
export type PerfName = (typeof PERFS)[PerfCode];
/** Every perf code, fastest first. */
export const PERF_CODES = Object.keys(PERFS).map(Number) as PerfCode[];
export const PERF_NAMES = PERF_CODES.map((code) => PERFS[code]);

export function isPerfCode(code: number): code is PerfCode {
	return Object.hasOwn(PERFS, code);
}

/** The name of a perf code, `undefined` for a code this portal does not know. */
export function perfName(code: number): PerfName | undefined {
	return isPerfCode(code) ? PERFS[code] : undefined;
}

/** The code of a perf name, `undefined` for an unknown name. */
export function perfCode(name: string): PerfCode | undefined {
	return PERF_CODES.find((code) => PERFS[code] === name);
}

/** Arena's game status names (`status_name` in `rest.rs`, PROTOCOL §3). */
export const ARENA_STATUSES = [
	'created',
	'started',
	'aborted',
	'mate',
	'resign',
	'stalemate',
	'timeout',
	'draw',
	'repetition',
	'abandon',
	'noStart',
	'fifty',
	'insufficient',
	'outoftime',
	'variantEnd'
] as const;
export type ArenaStatus = (typeof ARENA_STATUSES)[number];

/** Statuses of games that never really started: kept in the mirror, left out of game lists. */
export const UNLISTED_STATUSES: readonly ArenaStatus[] = ['aborted', 'noStart'];

export const ARENA_RESULTS = ['1-0', '0-1', '1/2-1/2', '*'] as const;
export type ArenaResult = (typeof ARENA_RESULTS)[number];

/** One side's rating change: display rating before, RD before, and `after - before`. */
export interface ArenaRatingChange {
	before: number;
	rd: number;
	delta: number;
}

export type ArenaGameRating =
	| { state: 'applied'; w: ArenaRatingChange; b: ArenaRatingChange }
	| { state: 'unrated' }
	| { state: 'failed' };

/** One archived game from arena's feed (`moves=1`), after validation. User ids are numbers. */
export interface ArenaGame {
	id: string;
	w: number;
	b: number;
	/** Initial time and increment, centiseconds. */
	init: number;
	inc: number;
	rated: boolean;
	perf: number;
	perf_name: string | null;
	src: number;
	start_ms: number;
	end_ms: number;
	st: ArenaStatus;
	res: ArenaResult;
	plies: number;
	seq: number;
	rating: ArenaGameRating;
	/** UCI moves separated by single spaces; `splitMoves` gives one per ply. */
	moves: string;
	/** Centiseconds; `clk[i]` is the mover's clock after ply `i + 1`. */
	clk: number[];
}

/** The UCI moves of a game, one per ply (an empty string has none). */
export function splitMoves(moves: string): string[] {
	return moves === '' ? [] : moves.split(' ');
}

/** Sync job names (`sync_job.name`), for health and the admin sync page. */
export const ARENA_FEED_JOB = 'arena_feed';
export const ARENA_RATINGS_JOB = 'arena_ratings';
export const ARENA_LEADERBOARD_JOB = 'arena_leaderboard';

/** `sync_state` key of the feed cursor: the last `seq` mirrored (decimal). */
export const FEED_SEQ_KEY = 'arena_feed:seq';
/** `sync_state` key of the id of the game at the cursor: the fence against a rewound arena. */
export const FEED_HEAD_KEY = 'arena_feed:head';

/** `sync_state` key of a perf's leaderboard meta (JSON `LeaderboardMeta`). */
export function leaderboardMetaKey(perf: PerfCode): string {
	return `arena_leaderboard:${perf}`;
}

/** What arena said about a leaderboard when it was mirrored: its time and filters. */
export interface LeaderboardMeta {
	/** Arena's `updated_ms` of the board. */
	updatedMs: number;
	/** The filters arena applied: games played, RD ceiling, days since the last game. */
	minGames: number;
	maxRd: number;
	activeDays: number;
}

export type GameRow = typeof game.$inferSelect;
export type GameSideRow = typeof gameSide.$inferSelect;
export type PlayerRatingRow = typeof playerRating.$inferSelect;
export type RatingDirtyRow = typeof ratingDirty.$inferSelect;
export type LeaderboardEntryRow = typeof leaderboardEntry.$inferSelect;
export type FeedRejectRow = typeof feedReject.$inferSelect;
