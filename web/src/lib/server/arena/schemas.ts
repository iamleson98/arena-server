import { z } from 'zod';
import { ARENA_RESULTS, ARENA_STATUSES, splitMoves, type ArenaGame } from './types.ts';

// One zod schema per arena answer (`docs/PROTOCOL.md` §6, `crates/arena-server/src/rest.rs`).
// `z.object` drops unknown keys, so arena may add fields. Lists are parsed item by item: a bad
// item is reported and skipped, the rest of the page stands.

/** A canonical decimal user id in `1..=2^53-1`, as a number. */
const userId = z
	.string()
	.regex(/^[1-9]\d{0,15}$/)
	.transform(Number)
	.refine(Number.isSafeInteger, 'user id out of range');
export const GAME_ID = /^[0-9A-Za-z]{8}$/;
const gameId = z.string().regex(GAME_ID);
/** Non-negative integers: times in ms, clocks in cs, counts. */
const uint = z.number().int().nonnegative();
const seq = z.number().int().positive();
const UCI = '[a-h][1-8][a-h][1-8][qrbn]?';
const MOVES = new RegExp(`^(?:${UCI}(?: ${UCI})*)?$`);

const change = z.object({ before: z.number().int(), rd: uint, delta: z.number().int() });
/** Arena sends `w` and `b` as `null` when no rating was applied; `z.object` strips them. */
const rating = z.discriminatedUnion('state', [
	z.object({ state: z.literal('applied'), w: change, b: change }),
	z.object({ state: z.literal('unrated') }),
	z.object({ state: z.literal('failed') })
]);

const arenaGameSchema = z
	.object({
		id: gameId,
		w: userId,
		b: userId,
		init: uint,
		inc: uint,
		rated: z.boolean(),
		perf: z.number().int().min(0).max(255),
		perf_name: z.string().nullable(),
		src: uint,
		start_ms: uint,
		end_ms: uint,
		st: z.enum(ARENA_STATUSES),
		res: z.enum(ARENA_RESULTS),
		plies: uint,
		seq,
		rating,
		moves: z.string().regex(MOVES, 'moves are not UCI separated by single spaces'),
		clk: z.array(uint)
	})
	// `game_side` holds one row per player and game
	.refine((g) => g.w !== g.b, 'both sides are the same user')
	.refine(
		(g) => splitMoves(g.moves).length === g.plies && g.clk.length === g.plies,
		'moves, clocks and plies disagree'
	);

/** A short, log-safe reason: the first issue's path (when it has one) and message. */
function reason(error: z.ZodError): string {
	const issue = error.issues[0];
	const message = issue?.message ?? 'invalid';
	const text = issue?.path.length ? `${issue.path.join('.')}: ${message}` : message;
	return text.slice(0, 200);
}

export type Parsed<T> = { ok: true; value: T } | { ok: false; reason: string };

/** One archived game (`games/{id}`, or a feed item with `moves=1`). */
export function parseArenaGame(item: unknown): Parsed<ArenaGame> {
	const parsed = arenaGameSchema.safeParse(item);
	return parsed.success
		? { ok: true, value: parsed.data }
		: { ok: false, reason: reason(parsed.error) };
}

/** The id and `seq` of a feed item that may be malformed: for the reject row and the fence. */
const looseItem = z.object({ id: z.unknown(), seq: z.unknown() });
export function itemKey(item: unknown): { id: string | null; seq: number | null } {
	const parsed = looseItem.safeParse(item);
	if (!parsed.success) return { id: null, seq: null };
	const id = gameId.safeParse(parsed.data.id);
	const position = seq.safeParse(parsed.data.seq);
	return {
		id: id.success ? id.data : null,
		seq: position.success ? position.data : null
	};
}

export const feedPageSchema = z.object({
	games: z.array(z.unknown()).max(200),
	next_seq: uint
});

const ratingRowSchema = z.object({
	user: userId,
	perf: z.number().int(),
	perf_name: z.string(),
	rating: z.number().int(),
	rd: uint,
	provisional: z.boolean(),
	games: uint,
	last_ms: uint
});
export type ArenaRatingRow = z.infer<typeof ratingRowSchema>;

export function parseRatingRow(body: unknown): Parsed<ArenaRatingRow> {
	const parsed = ratingRowSchema.safeParse(body);
	return parsed.success
		? { ok: true, value: parsed.data }
		: { ok: false, reason: reason(parsed.error) };
}

export const boardSchema = z.object({
	perf: z.string(),
	updated_ms: uint,
	min_games: uint,
	max_rd: uint,
	active_days: uint,
	players: z.array(z.unknown())
});

/** A leaderboard row; arena's `name` is ignored (names come from the portal's `user`). */
const boardRowSchema = z.object({
	rank: z.number().int().positive(),
	u: userId,
	r: z.number().int(),
	rd: uint,
	games: uint,
	last_ms: uint
});
export type ArenaBoardRow = z.infer<typeof boardRowSchema>;

export function parseBoardRow(item: unknown): Parsed<ArenaBoardRow> {
	const parsed = boardRowSchema.safeParse(item);
	return parsed.success
		? { ok: true, value: parsed.data }
		: { ok: false, reason: reason(parsed.error) };
}
