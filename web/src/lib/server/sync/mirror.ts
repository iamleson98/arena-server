import type { Statement } from 'better-sqlite3';
import { and, eq, inArray, ne } from 'drizzle-orm';
import type { Db } from '../db/connection.ts';
import { season, tournament, tournamentResult } from '../db/schema.ts';
import type { Conn } from './state.ts';

export const CHUNK_SIZE = 500;

/** Lets timers, I/O and page requests run between two synchronous units of work. */
export const yieldToLoop = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

/**
 * Runs `apply` over chunks of `CHUNK_SIZE`, one transaction per chunk, yielding to the event loop
 * in between, so a 5 000-row step never blocks requests for more than one short chunk.
 */
export async function inChunks<T>(
	db: Db,
	items: readonly T[],
	apply: (chunk: readonly T[]) => void,
	size = CHUNK_SIZE
): Promise<void> {
	for (let i = 0; i < items.length; i += size) {
		db.transaction(() => apply(items.slice(i, i + size)));
		if (i + size < items.length) await yieldToLoop();
	}
}

const statements = new WeakMap<object, Map<string, Statement>>();

/** Prepared statements are cached per connection: the hot loops below run thousands of rows. */
export function prepared(db: Db, sql: string): Statement {
	let cache = statements.get(db.$client);
	if (!cache) statements.set(db.$client, (cache = new Map()));
	let statement = cache.get(sql);
	if (!statement) cache.set(sql, (statement = db.$client.prepare(sql)));
	return statement;
}

export const userIdOf = (username: string): string => username.toLowerCase();

export interface MirrorUser {
	id: string;
	username: string;
	title?: string;
}

/** Makes sure each player has a `user` row (results reference it); never overwrites flags. */
export function ensureUsers(db: Db, users: readonly MirrorUser[], now: number): void {
	const insert = prepared(
		db,
		`INSERT INTO user (lichess_id, username, title, created_at) VALUES (?, ?, ?, ?)
		 ON CONFLICT(lichess_id) DO UPDATE SET username = excluded.username, title = excluded.title`
	);
	for (const entry of users) insert.run(entry.id, entry.username, entry.title ?? null, now);
}

export interface ResultRow {
	userId: string;
	lichessRank: number;
	score: number;
	performance: number | null;
	rating: number | null;
	/** Null = unknown (never overwrites a known value). */
	gamesPlayed: number | null;
	tieBreak: number | null;
	absent: boolean;
}

/**
 * `live`: never touches a row that is already final. `stage`: writes values but keeps the final
 * flag as it is (new rows are not final). `final`: writes final rows.
 */
export type WriteMode = 'live' | 'stage' | 'final';

const UPSERT_RESULT = (mode: WriteMode) => `
INSERT INTO tournament_result
 (tournament_id, user_id, lichess_rank, score, performance, rating, fetched_at, final, games_played, tie_break, absent)
VALUES (?, ?, ?, ?, ?, ?, ?, ${mode === 'final' ? 1 : 0}, ?, ?, ?)
ON CONFLICT(tournament_id, user_id) DO UPDATE SET
 lichess_rank = excluded.lichess_rank, score = excluded.score,
 performance = coalesce(excluded.performance, tournament_result.performance),
 rating = coalesce(excluded.rating, tournament_result.rating),
 fetched_at = excluded.fetched_at,
 games_played = coalesce(excluded.games_played, tournament_result.games_played),
 tie_break = coalesce(excluded.tie_break, tournament_result.tie_break),
 absent = excluded.absent${mode === 'final' ? ', final = 1' : ''}
${mode === 'live' ? 'WHERE tournament_result.final = 0' : ''}`;

export function upsertResults(
	db: Db,
	tournamentId: string,
	rows: readonly ResultRow[],
	mode: WriteMode,
	fetchedAt: number
): void {
	const statement = prepared(db, UPSERT_RESULT(mode));
	for (const row of rows) {
		statement.run(
			tournamentId,
			row.userId,
			row.lichessRank,
			row.score,
			row.performance,
			row.rating,
			fetchedAt,
			row.gamesPlayed,
			row.tieBreak,
			row.absent ? 1 : 0
		);
	}
}

export type StoredResult = Omit<ResultRow, 'userId'> & { final: boolean };

export function loadResults(conn: Conn, tournamentId: string): Map<string, StoredResult> {
	const map = new Map<string, StoredResult>();
	for (const row of conn
		.select()
		.from(tournamentResult)
		.where(eq(tournamentResult.tournamentId, tournamentId))
		.all()) {
		map.set(row.userId, {
			lichessRank: row.lichessRank,
			score: row.score,
			performance: row.performance,
			rating: row.rating,
			gamesPlayed: row.gamesPlayed,
			tieBreak: row.tieBreak,
			absent: row.absent,
			final: row.final
		});
	}
	return map;
}

/** Deletes the tournament's rows whose user is not in `keep` (a complete fetch is the truth). */
export function deleteResultsExcept(
	conn: Conn,
	tournamentId: string,
	keep: ReadonlySet<string>,
	options: { onlyLive: boolean }
): string[] {
	const stale = conn
		.select({ userId: tournamentResult.userId })
		.from(tournamentResult)
		.where(
			options.onlyLive
				? and(
						eq(tournamentResult.tournamentId, tournamentId),
						eq(tournamentResult.final, false)
					)
				: eq(tournamentResult.tournamentId, tournamentId)
		)
		.all()
		.map((row) => row.userId)
		.filter((id) => !keep.has(id));
	for (let i = 0; i < stale.length; i += CHUNK_SIZE) {
		conn.delete(tournamentResult)
			.where(
				and(
					eq(tournamentResult.tournamentId, tournamentId),
					inArray(tournamentResult.userId, stale.slice(i, i + CHUNK_SIZE))
				)
			)
			.run();
	}
	return stale;
}

/** Teams to poll: those of seasons that are not final, else the configured fallback. */
export function activeTeamIds(conn: Conn, fallback: string | undefined): string[] {
	const teams = conn
		.selectDistinct({ teamId: season.teamId })
		.from(season)
		.where(ne(season.status, 'final'))
		.all()
		.map((row) => row.teamId);
	if (teams.length === 0 && fallback) return [fallback];
	return teams;
}

export function runningTournaments(conn: Conn) {
	return conn.select().from(tournament).where(eq(tournament.status, 'started')).all();
}
