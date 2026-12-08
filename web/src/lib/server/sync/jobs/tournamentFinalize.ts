import { createHash } from 'node:crypto';
import { desc, eq, and, inArray } from 'drizzle-orm';
import { lichessSnapshot, seasonParticipant, tournament } from '../../db/schema.ts';
import type { Db } from '../../db/connection.ts';
import { isLichessError } from '../../lichess/errors.ts';
import { emitResultsChanged } from '../events.ts';
import {
	deleteResultsExcept,
	ensureUsers,
	inChunks,
	loadResults,
	prepared,
	upsertResults,
	userIdOf,
	type ResultRow,
	type StoredResult
} from '../mirror.ts';
import { deleteState, getJson, getState, listState, setJson, type Conn } from '../state.ts';
import type { JobContext, JobDefinition } from '../types.ts';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** Re-sync offsets from the finish: now, +10 min, +1 h, +24 h, then daily for 7 days (D-10). */
export const FINALIZE_OFFSETS_MS: readonly number[] = [
	0,
	10 * MINUTE,
	HOUR,
	DAY,
	2 * DAY,
	3 * DAY,
	4 * DAY,
	5 * DAY,
	6 * DAY,
	7 * DAY
];

export const SNAPSHOT_KIND = 'tournament_final';
export const finalizeKey = (id: string) => `finalize:${id}`;
export const recomputeKey = (id: string) => `recompute:t:${id}`;
export const RECOMPUTE_TOURNAMENT_PREFIX = 'recompute:t:';
export const diffKey = (id: string) => `result_diff:${id}`;
export const gamesKey = (id: string) => `games:${id}`;
export const blockedKey = (id: string) => `finalize_blocked:${id}`;
export const BLOCKED_PREFIX = 'finalize_blocked:';
const acceptedKey = (id: string) => `finalize_accepted:${id}`;
const forcedKey = (id: string) => `resync_forced:${id}`;

const DIFF_LIST_CAP = 200;
const RETRY_BASE_MS = 2 * MINUTE;
const RETRY_CAP_MS = HOUR;
/** The same failure this many times in a row blocks the tournament until an admin accepts. */
export const BLOCK_AFTER = 5;

export interface FinalizeState {
	/** Index into `FINALIZE_OFFSETS_MS` of the next scheduled fetch; the length when done. */
	step: number;
	/** When the next scheduled fetch is due. */
	nextAt: number;
	/** Consecutive failures and the last one; `retryAt` is the exponential backoff deadline. */
	attempts: number;
	lastError: string | null;
	retryAt: number;
	/** The last short count and how many times in a row it repeated. */
	short: { got: number; expected: number; count: number } | null;
}

export interface BlockedFinalize {
	at: number;
	reason: 'short_count' | 'not_found';
	got: number | null;
	expected: number | null;
}

export interface ResultDiff {
	at: number;
	step: number;
	added: string[];
	removed: string[];
	changed: { userId: string; from: number; to: number }[];
}

interface SnapshotRow {
	userId: string;
	rank: number;
	score: number;
	performance: number | null;
	rating: number | null;
	tieBreak: number | null;
	absent: boolean;
	gamesPlayed: number | null;
}

const fresh = (): FinalizeState => ({
	step: 0,
	nextAt: 0,
	attempts: 0,
	lastError: null,
	retryAt: 0,
	short: null
});

/** The step to run after a fetch at `now`: the first later offset that is still in the future. */
export function nextFinalizeStep(
	finishedAt: number,
	step: number,
	now: number
): Pick<FinalizeState, 'step' | 'nextAt'> {
	let next = step + 1;
	while (next < FINALIZE_OFFSETS_MS.length && finishedAt + FINALIZE_OFFSETS_MS[next]! <= now)
		next++;
	return {
		step: next,
		nextAt:
			next < FINALIZE_OFFSETS_MS.length
				? finishedAt + FINALIZE_OFFSETS_MS[next]!
				: Number.MAX_SAFE_INTEGER
	};
}

export function diffResults(previous: readonly SnapshotRow[], current: readonly SnapshotRow[]) {
	const before = new Map(previous.map((row) => [row.userId, row]));
	const after = new Map(current.map((row) => [row.userId, row]));
	const added = current.filter((row) => !before.has(row.userId)).map((row) => row.userId);
	const removed = previous.filter((row) => !after.has(row.userId)).map((row) => row.userId);
	const changed = current.flatMap((row) => {
		const old = before.get(row.userId);
		return old && (old.rank !== row.rank || old.score !== row.score)
			? [{ userId: row.userId, from: old.rank, to: row.rank }]
			: [];
	});
	return { added, removed, changed };
}

/** Forces one fresh authoritative fetch at the next run; the re-sync schedule is left intact. */
export function requestResync(conn: Conn, tournamentId: string, now: number): boolean {
	const found = conn
		.select({ status: tournament.status })
		.from(tournament)
		.where(eq(tournament.id, tournamentId))
		.get();
	if (found?.status !== 'finished') return false;
	setJson(conn, forcedKey(tournamentId), { at: now }, now);
	return true;
}

/**
 * Lets a blocked tournament finalize with the rows Lichess does stream (an admin decided the short
 * count is real, e.g. Lichess reports a stale player count).
 */
export function acceptBlockedFinalize(db: Db, tournamentId: string, now: number): boolean {
	const blocked = getJson<BlockedFinalize>(db, blockedKey(tournamentId));
	if (!blocked || blocked.got === null) return false;
	db.transaction((tx) => {
		setJson(tx, acceptedKey(tournamentId), { count: blocked.got, at: now }, now);
		deleteState(tx, blockedKey(tournamentId));
		const state = getJson<FinalizeState>(tx, finalizeKey(tournamentId)) ?? fresh();
		setJson(
			tx,
			finalizeKey(tournamentId),
			{ ...state, attempts: 0, retryAt: 0, short: null },
			now
		);
	});
	return true;
}

class ShortCount extends Error {
	readonly got: number;
	readonly expected: number;
	constructor(got: number, expected: number, bad: number) {
		super(`incomplete results: ${got}/${expected} players, ${bad} bad lines`);
		this.got = got;
		this.expected = expected;
	}
}

type TournamentRow = typeof tournament.$inferSelect;

async function collect(context: JobContext, t: TournamentRow, nbPlayers: number) {
	const rows: ResultRow[] = [];
	const users: { id: string; username: string; title?: string }[] = [];
	const options = {
		priority: 'finalize',
		signal: context.signal,
		allowEmpty: nbPlayers === 0
	} as const;
	const push = (username: string, title: string | undefined, row: Omit<ResultRow, 'userId'>) => {
		const id = userIdOf(username);
		users.push({ id, username, title });
		rows.push({ userId: id, ...row });
	};
	const stats =
		t.kind === 'arena'
			? // The sheet (games played) is expensive: asked for finished tournaments only.
				await context.client.arenaResults(
					t.lichessId,
					(l) =>
						push(l.username, l.title, {
							lichessRank: l.rank,
							score: l.score,
							performance: l.performance,
							rating: l.rating,
							gamesPlayed: l.sheet ? l.sheet.scores.length : null,
							tieBreak: null,
							absent: false
						}),
					{ ...options, sheet: true }
				)
			: await context.client.swissResults(
					t.lichessId,
					(l) =>
						push(l.username, l.title, {
							lichessRank: l.rank,
							score: l.points,
							performance: l.performance,
							rating: l.rating,
							gamesPlayed: null, // derived from the games export once it is done
							tieBreak: l.tieBreak,
							absent: l.absent === true
						}),
					options
				);
	return { rows, users, bad: stats.bad };
}

/**
 * The field frozen at the first final sync: players who played and were ever accepted into the
 * season (active, disqualified or removed; never a pending account or a stranger). Counting every
 * streamed row would let outsiders and no-shows lift a small event over the minimum field.
 */
function fieldSizeOf(conn: Conn, seasonId: string | null, rows: readonly ResultRow[]): number {
	const played = rows.filter((row) => !row.absent && row.gamesPlayed !== 0);
	if (seasonId === null) return played.length;
	const accepted = new Set(
		conn
			.select({ userId: seasonParticipant.userId })
			.from(seasonParticipant)
			.where(
				and(
					eq(seasonParticipant.seasonId, seasonId),
					inArray(seasonParticipant.status, ['active', 'dq', 'removed'])
				)
			)
			.all()
			.map((row) => row.userId)
	);
	return played.filter((row) => accepted.has(row.userId)).length;
}

const sameRow = (stored: StoredResult | undefined, row: ResultRow): boolean =>
	stored !== undefined &&
	stored.final &&
	stored.lichessRank === row.lichessRank &&
	stored.score === row.score &&
	stored.performance === (row.performance ?? stored.performance) &&
	stored.rating === (row.rating ?? stored.rating) &&
	stored.gamesPlayed === (row.gamesPlayed ?? stored.gamesPlayed) &&
	stored.tieBreak === (row.tieBreak ?? stored.tieBreak) &&
	stored.absent === row.absent;

async function finalizeOne(
	context: JobContext,
	t: TournamentRow,
	state: FinalizeState,
	forced: boolean
) {
	const { db, client, signal, now } = context;
	const options = { priority: 'finalize', signal } as const;
	let finished: boolean;
	let nbPlayers: number;
	if (t.kind === 'arena') {
		const detail = await client.arena(t.lichessId, options);
		finished = detail.isFinished === true;
		nbPlayers = detail.nbPlayers;
	} else {
		const detail = await client.swiss(t.lichessId, options);
		finished = detail.status === 'finished';
		nbPlayers = detail.nbPlayers;
	}
	if (!finished) return false;
	const { rows, users, bad } = await collect(context, t, nbPlayers);
	// Never authoritative: an unparseable line, or fewer players than Lichess says it has
	// (a clean early end of stream looks exactly like that), unless an admin accepted the count.
	const accepted = getJson<{ count: number }>(db, acceptedKey(t.id));
	const expected = accepted ? Math.min(accepted.count, nbPlayers) : nbPlayers;
	if (bad > 0 || rows.length < expected) throw new ShortCount(rows.length, nbPlayers, bad);

	const at = now();
	const finishedAt = t.finishedAt ?? at;
	const sorted = [...rows].sort(
		(a, b) => a.lichessRank - b.lichessRank || a.userId.localeCompare(b.userId)
	);
	const snapshotRows: SnapshotRow[] = sorted.map((r) => ({
		userId: r.userId,
		rank: r.lichessRank,
		score: r.score,
		performance: r.performance,
		rating: r.rating,
		tieBreak: r.tieBreak,
		absent: r.absent,
		gamesPlayed: r.gamesPlayed
	}));
	const body = JSON.stringify(snapshotRows);
	const hash = createHash('sha256').update(body).digest('hex');
	const previous = db
		.select()
		.from(lichessSnapshot)
		.where(and(eq(lichessSnapshot.kind, SNAPSHOT_KIND), eq(lichessSnapshot.refId, t.id)))
		.orderBy(desc(lichessSnapshot.fetchedAt))
		.limit(1)
		.get();
	const previousRows = !previous
		? []
		: previous.payloadHash === hash
			? snapshotRows
			: (JSON.parse(previous.body) as SnapshotRow[]);
	const diff = diffResults(previousRows, snapshotRows);
	const changedCount = diff.added.length + diff.removed.length + diff.changed.length;

	const stored = loadResults(db, t.id);
	const hadFinal = [...stored.values()].some((r) => r.final);
	await inChunks(db, users, (chunk) => ensureUsers(db, chunk, at));
	if (hadFinal) {
		// Re-sync: only rows that differ are rewritten.
		const changedRows = rows.filter((row) => !sameRow(stored.get(row.userId), row));
		await inChunks(db, changedRows, (chunk) => upsertResults(db, t.id, chunk, 'final', at));
	} else {
		// First final: stage as non-final rows (nobody reads those as authoritative), then swap.
		await inChunks(db, rows, (chunk) => upsertResults(db, t.id, chunk, 'stage', at));
	}
	db.transaction((tx) => {
		deleteResultsExcept(tx, t.id, new Set(rows.map((r) => r.userId)), { onlyLive: false });
		if (!hadFinal) {
			prepared(db, 'UPDATE tournament_result SET final = 1 WHERE tournament_id = ?').run(
				t.id
			);
		}
		tx.insert(lichessSnapshot)
			.values({
				id: crypto.randomUUID(),
				kind: SNAPSHOT_KIND,
				refId: t.id,
				payloadHash: hash,
				body,
				fetchedAt: at
			})
			// A revert (A -> B -> A) reuses the old row: refreshing fetched_at makes it the latest.
			.onConflictDoUpdate({
				target: [lichessSnapshot.kind, lichessSnapshot.refId, lichessSnapshot.payloadHash],
				set: { fetchedAt: at }
			})
			.run();
		tx.update(tournament)
			.set({
				status: 'finished',
				finishedAt,
				fieldSize: t.fieldSize ?? fieldSizeOf(tx, t.seasonId, rows)
			})
			.where(eq(tournament.id, t.id))
			.run();
		if (!hadFinal || changedCount > 0) {
			setJson(tx, recomputeKey(t.id), { at, seasonId: t.seasonId, step: state.step }, at);
			const cap = <T>(list: T[]) => list.slice(0, DIFF_LIST_CAP);
			setJson(
				tx,
				diffKey(t.id),
				{
					at,
					step: state.step,
					added: cap(diff.added),
					removed: cap(diff.removed),
					changed: cap(diff.changed)
				} satisfies ResultDiff,
				at
			);
			if (previous)
				setJson(tx, gamesKey(t.id), { done: false, next: 0, stored: 0, since: at }, at);
		}
		const next = forced ? {} : nextFinalizeStep(finishedAt, state.step, at);
		setJson(
			tx,
			finalizeKey(t.id),
			{
				...state,
				...next,
				attempts: 0,
				lastError: null,
				retryAt: 0,
				short: null
			} satisfies FinalizeState,
			at
		);
		deleteState(tx, forcedKey(t.id));
		deleteState(tx, blockedKey(t.id));
	});
	if (changedCount > 0 || state.step === 0 || forced) {
		emitResultsChanged({
			tournamentId: t.id,
			seasonId: t.seasonId,
			final: true,
			changed: changedCount,
			at
		});
	}
	return true;
}

function recordFailure(
	conn: Conn,
	t: TournamentRow,
	state: FinalizeState,
	error: unknown,
	at: number
) {
	const attempts = state.attempts + 1;
	const message = (error instanceof Error ? error.message : String(error)).slice(0, 300);
	const short =
		error instanceof ShortCount
			? {
					got: error.got,
					expected: error.expected,
					count:
						state.short?.got === error.got && state.short.expected === error.expected
							? state.short.count + 1
							: 1
				}
			: null;
	const notFound = isLichessError(error) && error.kind === 'http' && error.status === 404;
	setJson(
		conn,
		finalizeKey(t.id),
		{
			...state,
			attempts,
			lastError: message,
			retryAt: at + Math.min(RETRY_CAP_MS, RETRY_BASE_MS * 2 ** (attempts - 1)),
			short
		} satisfies FinalizeState,
		at
	);
	if ((short && short.count >= BLOCK_AFTER) || (notFound && attempts >= BLOCK_AFTER)) {
		setJson(
			conn,
			blockedKey(t.id),
			{
				at,
				reason: short ? 'short_count' : 'not_found',
				got: short?.got ?? null,
				expected: short?.expected ?? null
			} satisfies BlockedFinalize,
			at
		);
	}
}

/** Tournaments Lichess finished that are not yet final, with their failure state. */
export function blockedFinalizations(
	conn: Conn
): { tournamentId: string; blocked: BlockedFinalize }[] {
	return listState(conn, BLOCKED_PREFIX).map((row) => ({
		tournamentId: row.key.slice(BLOCKED_PREFIX.length),
		blocked: JSON.parse(row.value) as BlockedFinalize
	}));
}

/**
 * Authoritative results of finished tournaments: fetched once Lichess reports `finished`, then
 * re-synced on the D-10 schedule or on `requestResync`. A tournament that fails backs off from
 * 2 minutes to 1 hour; the same short count five times blocks it until `acceptBlockedFinalize`.
 */
export const tournamentFinalizeJob: JobDefinition = {
	name: 'tournament_finalize',
	cadenceMs: 30_000,
	onDemand: true,
	async run(context) {
		const { db, now } = context;
		const finished = db
			.select()
			.from(tournament)
			.where(eq(tournament.status, 'finished'))
			.all();
		let items = 0;
		let failedItems = 0;
		let attempted = 0;
		let firstError: unknown;
		for (const t of finished) {
			if (getState(db, blockedKey(t.id)) !== undefined) continue;
			const state = { ...fresh(), ...getJson<Partial<FinalizeState>>(db, finalizeKey(t.id)) };
			const forced = getState(db, forcedKey(t.id)) !== undefined;
			const scheduled = state.step < FINALIZE_OFFSETS_MS.length && now() >= state.nextAt;
			if (!(forced || scheduled) || now() < state.retryAt) continue;
			attempted++;
			try {
				if (await finalizeOne(context, t, state, forced && !scheduled)) items++;
				else setJson(db, finalizeKey(t.id), { ...state, nextAt: 0 }, now());
			} catch (error) {
				if (isLichessError(error) && (error.kind === 'paused' || error.kind === 'aborted'))
					throw error;
				failedItems++;
				firstError ??= error;
				recordFailure(db, t, state, error, now());
			}
		}
		if (attempted === 0) return { items: 0, skipped: true };
		if (items === 0 && failedItems > 0) throw firstError;
		return { items, failedItems };
	}
};
