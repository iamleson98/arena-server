import { and, asc, eq } from 'drizzle-orm';
import { tournament, tournamentGame, tournamentResult } from '../../db/schema.ts';
import { isLichessError } from '../../lichess/errors.ts';
import type { GameLine } from '../../lichess/schemas.ts';
import { prepared } from '../mirror.ts';
import { getJson, setJson, type Conn } from '../state.ts';
import type { JobContext, JobDefinition } from '../types.ts';
import { finalizeKey, gamesKey, type FinalizeState } from './tournamentFinalize.ts';
import { liveFetchDue } from './tournamentLive.ts';

const BATCH = 50;
const RESUME_DELAY_MS = 15_000;
const NOT_IDLE_DELAY_MS = 30_000;
const RETRY_BASE_MS = 120_000;
const RETRY_CAP_MS = 3_600_000;

export interface GamesState {
	done: boolean;
	/** Index of the next player (final rank order) whose games are still to be exported. */
	next: number;
	/** Games written so far (a game is written once per player it was exported for). */
	stored: number;
	/** Games fetched before this time are stale (a re-sync changed the results): export again. */
	since?: number;
	attempts?: number;
	lastError?: string | null;
	retryAt?: number;
	lastTriedAt?: number;
}

class Yield extends Error {}

/** Only these finished games carry no result; every other game without a winner was a draw. */
const VOID = new Set(['aborted', 'noStart', 'created', 'started', 'unknownFinish']);

export function gameResult(game: Pick<GameLine, 'winner' | 'status'>): string {
	return game.winner ?? (VOID.has(game.status) ? 'void' : 'draw');
}

function toRow(
	tournamentId: string,
	game: GameLine,
	fetchedAt: number
): typeof tournamentGame.$inferInsert {
	const { white, black } = game.players;
	const accuracy: Record<string, number> = {};
	if (white.analysis?.accuracy !== undefined) accuracy[white.user.id] = white.analysis.accuracy;
	if (black.analysis?.accuracy !== undefined) accuracy[black.user.id] = black.analysis.accuracy;
	return {
		id: game.id,
		tournamentId,
		whiteId: white.user.id,
		blackId: black.user.id,
		result: gameResult(game),
		clocks: game.clocks ?? null,
		accuracy: Object.keys(accuracy).length > 0 ? accuracy : null,
		evals: game.analysis && game.analysis.length > 0 ? game.analysis : null,
		fetchedAt
	};
}

type Tournament = typeof tournament.$inferSelect;

/** Finalised tournaments whose games export is not done, with their state. */
export function gamesBacklog(conn: Conn): { tournament: Tournament; state: GamesState }[] {
	return conn
		.select()
		.from(tournament)
		.where(eq(tournament.status, 'finished'))
		.all()
		.flatMap((t) => {
			const finalized = getJson<FinalizeState>(conn, finalizeKey(t.id));
			if (!finalized || finalized.step < 1) return [];
			const state = getJson<GamesState>(conn, gamesKey(t.id)) ?? {
				done: false,
				next: 0,
				stored: 0
			};
			return state.done ? [] : [{ tournament: t, state }];
		});
}

/** Players whose games to export, best rank first (the finalists come first). */
function playersOf(conn: Conn, tournamentId: string): string[] {
	return conn
		.select({
			userId: tournamentResult.userId,
			gamesPlayed: tournamentResult.gamesPlayed,
			absent: tournamentResult.absent
		})
		.from(tournamentResult)
		.where(
			and(eq(tournamentResult.tournamentId, tournamentId), eq(tournamentResult.final, true))
		)
		.orderBy(asc(tournamentResult.lichessRank), asc(tournamentResult.userId))
		.all()
		.filter((row) => !row.absent && row.gamesPlayed !== 0)
		.map((row) => row.userId);
}

async function exportTournament(
	context: JobContext,
	t: Tournament,
	state: GamesState
): Promise<'done' | 'yield'> {
	const { db, client, lane, now, signal } = context;
	const players = playersOf(db, t.id);
	const shouldYield = () => lane.hasWaitingAbove('games') || liveFetchDue(now());
	let progressed = 0; // players finished in this run: the first one always completes
	for (let index = state.next; index < players.length; index++) {
		if (progressed > 0 && shouldYield()) return 'yield';
		let batch: GameLine[] = [];
		const commit = () => {
			if (batch.length === 0) return;
			const rows = batch.map((game) => toRow(t.id, game, now()));
			batch = [];
			db.transaction((tx) => {
				for (const row of rows) {
					tx.insert(tournamentGame)
						.values(row)
						.onConflictDoUpdate({ target: tournamentGame.id, set: row })
						.run();
				}
				state.stored += rows.length;
				setJson(tx, gamesKey(t.id), state, now());
			});
		};
		try {
			await client.tournamentGames(
				t.kind as 'arena' | 'swiss',
				t.lichessId,
				(game) => {
					batch.push(game);
					if (batch.length >= BATCH) commit();
					if (progressed > 0 && shouldYield()) {
						commit();
						throw new Yield();
					}
				},
				{ priority: 'games', signal, player: players[index] }
			);
		} catch (error) {
			if (error instanceof Yield) return 'yield'; // this player is redone next run
			throw error;
		}
		commit();
		state.next = index + 1;
		setJson(db, gamesKey(t.id), state, now());
		progressed++;
	}
	if (t.kind === 'swiss') {
		// A swiss result carries no game count: derive it from the export (null until then).
		prepared(
			db,
			`UPDATE tournament_result SET games_played = (
			   SELECT COUNT(*) FROM tournament_game g WHERE g.tournament_id = tournament_result.tournament_id
			    AND (g.white_id = tournament_result.user_id OR g.black_id = tournament_result.user_id))
			 WHERE tournament_id = ?`
		).run(t.id);
	}
	return 'done';
}

/**
 * Exports the games (clocks, accuracy, evaluations) of each finalised tournament, per player with
 * the `player=` filter (finalists first), only while the lane is idle. The cursor is the number of
 * players done, so a kill or a yield loses at most the player in flight and the export always
 * makes progress. Tournaments rotate by last attempt and a failing one backs off on its own.
 */
export const tournamentGamesJob: JobDefinition = {
	name: 'tournament_games',
	cadenceMs: 60_000,
	budgetMs: 30 * 60_000,
	onDemand: true,
	async run(context) {
		const { db, lane, now } = context;
		const backlog = gamesBacklog(db)
			.filter(({ state }) => (state.retryAt ?? 0) <= now())
			.sort((a, b) => (a.state.lastTriedAt ?? 0) - (b.state.lastTriedAt ?? 0));
		if (backlog.length === 0) return { items: 0, skipped: true };
		if (!lane.isIdle() || liveFetchDue(now())) {
			return { items: 0, skipped: true, nextRunAt: now() + NOT_IDLE_DELAY_MS };
		}
		let items = 0;
		let failed = 0;
		let firstError: unknown;
		for (const { tournament: t, state } of backlog) {
			state.lastTriedAt = now();
			try {
				const outcome = await exportTournament(context, t, state);
				items += state.stored;
				if (outcome === 'yield') {
					setJson(db, gamesKey(t.id), state, now());
					return { items, partial: true, nextRunAt: now() + RESUME_DELAY_MS };
				}
				setJson(
					db,
					gamesKey(t.id),
					{ ...state, done: true, attempts: 0, lastError: null },
					now()
				);
			} catch (error) {
				if (isLichessError(error) && (error.kind === 'paused' || error.kind === 'aborted'))
					throw error;
				failed++;
				firstError ??= error;
				const attempts = (state.attempts ?? 0) + 1;
				setJson(
					db,
					gamesKey(t.id),
					{
						...state,
						attempts,
						lastError: (error instanceof Error ? error.message : String(error)).slice(
							0,
							300
						),
						retryAt: now() + Math.min(RETRY_CAP_MS, RETRY_BASE_MS * 2 ** (attempts - 1))
					},
					now()
				);
			}
		}
		if (items === 0 && failed > 0) throw firstError;
		return { items, failedItems: failed };
	}
};
