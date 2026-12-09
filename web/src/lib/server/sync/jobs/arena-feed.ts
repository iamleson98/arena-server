import { and, eq, sql } from 'drizzle-orm';
import {
	arenaClient,
	FEED_PAGE_LIMIT,
	type ArenaClient,
	type FeedItem
} from '../../arena/client.ts';
import { ArenaProtocolError } from '../../arena/errors.ts';
import {
	ARENA_FEED_JOB,
	FEED_HEAD_KEY,
	FEED_SEQ_KEY,
	isPerfCode,
	UNLISTED_STATUSES,
	type ArenaGame
} from '../../arena/types.ts';
import type { Db } from '../../db/connection.ts';
import { feedReject, game, gameSide, ratingDirty, syncState } from '../../db/schema.ts';
import { logger } from '../../http/logger.ts';
import { yieldToLoop } from '../mirror.ts';
import { getState, setState, type Conn } from '../state.ts';
import type { JobDefinition } from '../types.ts';

// Mirrors arena's feed of archived games (skill `arena-sync`, item 4). The cursor is
// `sync_state[arena_feed:seq]`, advanced by compare-and-set in the same transaction as the chunk
// of a page it covers: a crash replays at most the rest of one page, and a replay changes nothing
// (games are keyed by id, written once). `arena_feed:head` holds the id of the game at the cursor; every run first
// checks that arena still serves that game there, so a restored arena whose `seq` went back is
// noticed instead of silently skipping or duplicating games.

export const FEED_CADENCE_MS = 5000;
/** How a failed fence check starts its error (`sync_state[last_error:arena_feed]`). */
export const FENCE_MISMATCH = 'feed fence mismatch';
/** Pages per run; a run that ends on a full page runs again at once (backfill). */
export const FEED_MAX_PAGES = 10;

/** The run stops without touching the mirror: arena's answer cannot be trusted as a page. */
class FeedRefusedError extends ArenaProtocolError {
	constructor(message: string) {
		super('/api/v1/feed', message);
	}
}

const keyOf = (item: FeedItem) =>
	item.ok ? { id: item.game.id, seq: item.game.seq } : { id: item.id, seq: item.seq };

function readCursor(conn: Conn): number {
	const value = getState(conn, FEED_SEQ_KEY) ?? '0';
	if (!/^(0|[1-9]\d{0,15})$/.test(value)) {
		throw new Error(`sync_state ${FEED_SEQ_KEY} is not a sequence number`);
	}
	return Number(value);
}

/** Games per transaction: a page is written in chunks so no write blocks the loop for long. */
export const FEED_CHUNK = 50;

/** A slice of a page written in one transaction; the cursor moves to `endSeq`, the head to `head`. */
export interface FeedChunk {
	items: FeedItem[];
	endSeq: number;
	head: string;
}

/**
 * Checks a whole non-empty page against the cursor before any of it is written, then cuts it into
 * chunks of about `FEED_CHUNK` items. Throws `FeedRefusedError` for a page that would move the
 * cursor back, carries an item outside `(prev, next]` or out of order, or lacks the item at
 * `next` (unless the last item's own `seq` is unreadable: then it is that item, rejected). A chunk ends on an item with a readable `seq`: arena serves the page in `seq` order, so
 * after a crash between chunks the feed resumes right after that item and an item whose `seq`
 * could not be read is never served twice.
 */
export function planPage(items: FeedItem[], prev: number, next: number): FeedChunk[] {
	if (next <= prev)
		throw new FeedRefusedError(`next_seq ${next} does not pass the cursor ${prev}`);
	let last = prev;
	let head: string | undefined;
	for (const item of items) {
		const { id, seq } = keyOf(item);
		if (seq === null) continue;
		if (seq <= prev || seq > next) {
			throw new FeedRefusedError(`item seq ${seq} outside (${prev}, ${next}]`);
		}
		if (seq <= last) throw new FeedRefusedError(`item seq ${seq} out of order`);
		last = seq;
		if (seq === next) head = id ?? '';
	}
	if (head === undefined) {
		// arena names the last item's seq in `next_seq`; when that item's own `seq` cannot be
		// read it is rejected like any bad item and the cursor still moves (head unknown: `''`)
		const lastItem = items.at(-1);
		if (!lastItem || keyOf(lastItem).seq !== null) {
			throw new FeedRefusedError(`no item at next_seq ${next}`);
		}
		head = '';
	}
	const chunks: FeedChunk[] = [];
	let current: FeedItem[] = [];
	for (const item of items) {
		current.push(item);
		const { id, seq } = keyOf(item);
		if (current.length >= FEED_CHUNK && seq !== null && seq !== next) {
			chunks.push({ items: current, endSeq: seq, head: id ?? '' });
			current = [];
		}
	}
	chunks.push({ items: current, endSeq: next, head });
	return chunks;
}

/**
 * Writes one archived game: the `game` row, both `game_side` rows and the rating refresh marks.
 * Returns `inserted`, `duplicate` (the same game at the same `seq`: a replay) or a conflict
 * reason (the id or the `seq` is already mirrored for something else).
 */
export function writeArenaGame(
	conn: Conn,
	g: ArenaGame,
	now: number
): 'inserted' | 'duplicate' | { conflict: string } {
	const applied = g.rating.state === 'applied' ? g.rating : undefined;
	const inserted = conn
		.insert(game)
		.values({
			id: g.id,
			seq: g.seq,
			whiteId: g.w,
			blackId: g.b,
			initCs: g.init,
			incCs: g.inc,
			rated: g.rated,
			perf: g.perf,
			src: g.src,
			startMs: g.start_ms,
			endMs: g.end_ms,
			status: g.st,
			result: g.res,
			plies: g.plies,
			ratingState: g.rating.state,
			wBefore: applied?.w.before ?? null,
			wRd: applied?.w.rd ?? null,
			wDelta: applied?.w.delta ?? null,
			bBefore: applied?.b.before ?? null,
			bRd: applied?.b.rd ?? null,
			bDelta: applied?.b.delta ?? null,
			moves: g.moves,
			clk: g.clk,
			mirroredAt: now
		})
		.onConflictDoNothing()
		.run();
	if (inserted.changes === 0) {
		const existing = conn.select({ seq: game.seq }).from(game).where(eq(game.id, g.id)).get();
		if (existing?.seq === g.seq) return 'duplicate';
		return {
			conflict: existing
				? `game already mirrored at seq ${existing.seq}`
				: 'seq already mirrored for another game'
		};
	}
	const listed = !UNLISTED_STATUSES.includes(g.st);
	for (const [color, user, opponent, side] of [
		['w', g.w, g.b, applied?.w],
		['b', g.b, g.w, applied?.b]
	] as const) {
		conn.insert(gameSide)
			.values({
				userId: user,
				gameId: g.id,
				color,
				opponentId: opponent,
				perf: g.perf,
				rated: g.rated,
				endMs: g.end_ms,
				listed,
				ratingAfter: side ? side.before + side.delta : null
			})
			.run();
		if (side && isPerfCode(g.perf)) {
			conn.insert(ratingDirty)
				.values({ userId: user, perf: g.perf, seq: g.seq })
				.onConflictDoUpdate({
					target: [ratingDirty.userId, ratingDirty.perf],
					set: { seq: sql`max(${ratingDirty.seq}, excluded.seq)` }
				})
				.run();
		}
	}
	return 'inserted';
}

/** An open transaction of `db.transaction`. */
type SQLiteTx = Parameters<Parameters<Db['transaction']>[0]>[0];

/** A SQLite constraint failure (CHECK, UNIQUE, FOREIGN KEY, trigger), drizzle-wrapped or not. */
function constraintFailure(error: unknown): string | undefined {
	for (let e: unknown = error; e instanceof Error; e = e.cause) {
		const code = (e as { code?: unknown }).code;
		if (typeof code === 'string' && code.startsWith('SQLITE_CONSTRAINT')) {
			return `${code}: ${e.message}`.slice(0, 200);
		}
	}
	return undefined;
}

/**
 * Writes one game inside a savepoint: a constraint the game breaks (a value the zod schema let
 * through but the table refuses) rolls back that game only and becomes its reject reason. Any
 * other error (disk, busy) still fails the whole chunk, so no valid game is skipped.
 */
function writeInSavepoint(
	tx: SQLiteTx,
	g: ArenaGame,
	now: number
): ReturnType<typeof writeArenaGame> {
	try {
		return tx.transaction((savepoint) => writeArenaGame(savepoint, g, now));
	} catch (error) {
		const failure = constraintFailure(error);
		if (failure === undefined) throw error;
		return { conflict: `write refused: ${failure}` };
	}
}

/**
 * One chunk in one transaction: compare-and-set of the cursor from `prev` to `next`, the games,
 * the rejects and the new head. Throws (rolling everything back) when the cursor moved.
 */
function writeChunk(
	db: Db,
	items: FeedItem[],
	prev: number,
	next: number,
	head: string,
	now: number
): { inserted: number; rejected: number } {
	return db.transaction((tx) => {
		const moved = tx
			.update(syncState)
			.set({ value: String(next), updatedAt: now })
			.where(and(eq(syncState.key, FEED_SEQ_KEY), eq(syncState.value, String(prev))))
			.run();
		if (moved.changes !== 1) throw new Error('feed cursor moved under this run');
		setState(tx, FEED_HEAD_KEY, head, now);
		let inserted = 0;
		let rejected = 0;
		for (const item of items) {
			const outcome = item.ok
				? writeInSavepoint(tx, item.game, now)
				: { conflict: item.reason };
			if (outcome === 'inserted') inserted++;
			else if (outcome !== 'duplicate') {
				rejected++;
				const { id, seq } = keyOf(item);
				tx.insert(feedReject)
					.values({ seq, gameId: id, reason: outcome.conflict, at: now })
					.run();
				logger.warn(
					{ seq, game: id, reason: outcome.conflict },
					'arena feed item rejected'
				);
			}
		}
		return { inserted, rejected };
	});
}

/** Fails the run when arena no longer has the mirrored head game at the cursor's `seq`. */
async function checkFence(
	db: Db,
	client: ArenaClient,
	cursor: number,
	options: { signal: AbortSignal; pauses: { ms: number } }
): Promise<void> {
	if (cursor === 0) return;
	const head = getState(db, FEED_HEAD_KEY) ?? '';
	const page = await client.feed(cursor - 1, 1, options);
	const item = page.items[0];
	const found = item ? keyOf(item) : undefined;
	// a head of `''` is an item whose id (or seq) could not be read: match it as such
	const seqMatches = found?.seq === cursor || (head === '' && found?.seq === null);
	if (found && seqMatches && (found.id ?? '') === head) return;
	logger.error(
		{ cursor, found: found?.seq ?? null },
		'arena feed fence mismatch: arena was restored or its seq rewound; the cursor is kept'
	);
	throw new Error(
		`${FENCE_MISMATCH} at seq ${cursor}: arena no longer serves the mirrored game there (restored or rewound); the cursor is kept. Re-anchor the feed: RUNBOOK "arena restored"`
	);
}

export function createArenaFeedJob(client: () => ArenaClient = arenaClient): JobDefinition {
	return {
		name: ARENA_FEED_JOB,
		cadenceMs: FEED_CADENCE_MS,
		// A run with nothing new is a healthy check: the banner stays off while nobody plays.
		onDemand: true,
		budgetMs: 120_000,
		maxBackoffMs: 60_000,
		async run({ db, now, signal }) {
			const api = client();
			const options = { signal, pauses: { ms: 0 } };
			db.insert(syncState)
				.values({ key: FEED_SEQ_KEY, value: '0', updatedAt: now() })
				.onConflictDoNothing()
				.run();
			let cursor = readCursor(db);
			await checkFence(db, api, cursor, options);
			let items = 0;
			let failedItems = 0;
			let pages = 0;
			let full = false;
			while (pages < FEED_MAX_PAGES) {
				const page = await api.feed(cursor, FEED_PAGE_LIMIT, options);
				if (page.items.length === 0) {
					if (page.nextSeq !== cursor) {
						throw new FeedRefusedError(`empty page moves next_seq to ${page.nextSeq}`);
					}
					full = false;
					break;
				}
				const chunks = planPage(page.items, cursor, page.nextSeq);
				for (const chunk of chunks) {
					// parsing and each chunk's write are separate synchronous blocks: requests run between
					await yieldToLoop();
					const written = writeChunk(
						db,
						chunk.items,
						cursor,
						chunk.endSeq,
						chunk.head,
						now()
					);
					items += written.inserted;
					failedItems += written.rejected;
					cursor = chunk.endSeq;
				}
				pages++;
				full = page.items.length === FEED_PAGE_LIMIT;
				if (!full) break;
			}
			if (pages === 0) return { items: 0, skipped: true, pausedMs: options.pauses.ms };
			return {
				items,
				failedItems,
				pausedMs: options.pauses.ms,
				...(full ? { nextRunAt: now() } : {})
			};
		}
	};
}

export const arenaFeedJob = createArenaFeedJob();
