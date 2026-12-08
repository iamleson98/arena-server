import { and, eq, isNotNull } from 'drizzle-orm';
import { tournament } from '../../db/schema.ts';
import { isLichessError } from '../../lichess/errors.ts';
import { ArenaStandingPlayer } from '../../lichess/schemas.ts';
import { emitResultsChanged } from '../events.ts';
import {
	deleteResultsExcept,
	ensureUsers,
	loadResults,
	prepared,
	upsertResults,
	userIdOf,
	type ResultRow
} from '../mirror.ts';
import { getJson, setJson } from '../state.ts';
import type { JobContext, JobDefinition } from '../types.ts';

/** Single-tournament endpoint (top standing, player count) every 15 s, full results every 60 s. */
export const LIVE_CADENCE_MS = 15_000;
export const LIVE_RESULTS_EVERY_MS = 60_000;
const RESULTS_TOLERANCE_MS = 5_000;
export const LIVE_RESULTS_NB = 200;
const BATCH = 100;

export interface LiveState {
	nbPlayers: number | null;
	detailAt: number | null;
	resultsAt: number | null;
}

export const liveKey = (tournamentId: string) => `live:${tournamentId}`;

let nextLiveDueAt = Number.POSITIVE_INFINITY;

/** True when a live fetch is due: the games export and profile sweeps yield between lines. */
export const liveFetchDue = (now: number): boolean => now >= nextLiveDueAt;

type Tournament = typeof tournament.$inferSelect;

/** Live writes only happen while the tournament is still `started` (checked inside the transaction). */
const stillRunning = (db: JobContext['db'], id: string): boolean =>
	prepared(db, 'SELECT 1 AS ok FROM tournament WHERE id = ? AND status = ?').get(
		id,
		'started'
	) !== undefined;

function changedCount(before: ReturnType<typeof loadResults>, rows: readonly ResultRow[]): number {
	let changed = 0;
	for (const row of rows) {
		const old = before.get(row.userId);
		if (!old || old.lichessRank !== row.lichessRank || old.score !== row.score) changed++;
	}
	return changed;
}

function announce(t: Tournament, changed: number, at: number): void {
	if (changed > 0) {
		emitResultsChanged({ tournamentId: t.id, seasonId: t.seasonId, final: false, changed, at });
	}
}

async function fetchDetail(context: JobContext, t: Tournament, state: LiveState, at: number) {
	const { db, client, signal } = context;
	const options = { priority: 'live', signal } as const;
	if (t.kind === 'arena') {
		const detail = await client.arena(t.lichessId, options);
		const players = detail.standing?.players ?? [];
		const rows: ResultRow[] = [];
		const users: { id: string; username: string; title?: string }[] = [];
		for (const raw of players) {
			const parsed = ArenaStandingPlayer.safeParse(raw);
			if (!parsed.success) continue;
			const id = userIdOf(parsed.data.name);
			users.push({ id, username: parsed.data.name, title: parsed.data.title });
			rows.push({
				userId: id,
				lichessRank: parsed.data.rank,
				score: parsed.data.score,
				performance: null,
				rating: parsed.data.rating,
				gamesPlayed: null,
				tieBreak: null,
				absent: false
			});
		}
		const before = loadResults(db, t.id);
		const changed = changedCount(before, rows);
		db.transaction((tx) => {
			if (!stillRunning(db, t.id)) return; // finalize took over: no stray live rows
			ensureUsers(db, users, at);
			upsertResults(db, t.id, rows, 'live', at);
			if (detail.isFinished) {
				tx.update(tournament)
					.set({ status: 'finished', finishedAt: t.finishedAt ?? at })
					.where(and(eq(tournament.id, t.id), eq(tournament.status, 'started')))
					.run();
			}
		});
		announce(t, changed, at);
		state.nbPlayers = detail.nbPlayers;
		return rows.length;
	}
	const detail = await client.swiss(t.lichessId, options);
	state.nbPlayers = detail.nbPlayers;
	if (detail.status === 'finished') {
		db.update(tournament)
			.set({ status: 'finished', finishedAt: t.finishedAt ?? at })
			.where(and(eq(tournament.id, t.id), eq(tournament.status, 'started')))
			.run();
	}
	return 0;
}

async function fetchResults(context: JobContext, t: Tournament, at: number) {
	const { db, client, signal } = context;
	const options = { priority: 'live', signal, nb: LIVE_RESULTS_NB, allowEmpty: true } as const;
	const before = loadResults(db, t.id);
	const seen = new Set<string>();
	let batch: ResultRow[] = [];
	let users: { id: string; username: string; title?: string }[] = [];
	let changed = 0;
	const flush = () => {
		if (batch.length === 0) return;
		const rows = batch;
		const people = users;
		batch = [];
		users = [];
		changed += changedCount(before, rows);
		db.transaction(() => {
			if (!stillRunning(db, t.id)) return;
			ensureUsers(db, people, at);
			upsertResults(db, t.id, rows, 'live', at);
		});
	};
	const add = (username: string, title: string | undefined, row: Omit<ResultRow, 'userId'>) => {
		const id = userIdOf(username);
		seen.add(id);
		users.push({ id, username, title });
		batch.push({ userId: id, ...row });
		if (batch.length >= BATCH) flush();
	};
	const stats =
		t.kind === 'arena'
			? await client.arenaResults(
					t.lichessId,
					(line) =>
						add(line.username, line.title, {
							lichessRank: line.rank,
							score: line.score,
							performance: line.performance,
							rating: line.rating,
							gamesPlayed: null,
							tieBreak: null,
							absent: false
						}),
					options
				)
			: await client.swissResults(
					t.lichessId,
					(line) =>
						add(line.username, line.title, {
							lichessRank: line.rank,
							score: line.points,
							performance: line.performance,
							rating: line.rating,
							gamesPlayed: null,
							tieBreak: line.tieBreak,
							absent: line.absent === true
						}),
					options
				);
	flush();
	if (stats.bad === 0) {
		db.transaction((tx) => {
			if (!stillRunning(db, t.id)) return;
			changed += deleteResultsExcept(tx, t.id, seen, { onlyLive: true }).length;
		});
	}
	announce(t, changed, at);
	return seen.size;
}

/**
 * Live board of every running season tournament (docs/ARCHITECTURE.md §11): rows are written with
 * `final=0` and never touch a row that is already final. A failure keeps the last data; the lag
 * grows until the next success, which is what the stale badge reads.
 */
export const tournamentLiveJob: JobDefinition = {
	name: 'tournament_live',
	cadenceMs: LIVE_CADENCE_MS,
	budgetMs: 60_000,
	maxBackoffMs: 60_000,
	onDemand: true,
	async run(context) {
		const { db, now } = context;
		const running = db
			.select()
			.from(tournament)
			.where(and(eq(tournament.status, 'started'), isNotNull(tournament.seasonId)))
			.all();
		nextLiveDueAt =
			running.length === 0 ? Number.POSITIVE_INFINITY : now() + LIVE_CADENCE_MS - 1000;
		if (running.length === 0) return { items: 0, skipped: true };
		let items = 0;
		let failedItems = 0;
		let firstError: unknown;
		for (const t of running) {
			const at = now();
			const state = getJson<LiveState>(db, liveKey(t.id)) ?? {
				nbPlayers: null,
				detailAt: null,
				resultsAt: null
			};
			try {
				await fetchDetail(context, t, state, at);
				state.detailAt = at;
				const dueResults =
					state.resultsAt === null ||
					at - state.resultsAt >= LIVE_RESULTS_EVERY_MS - RESULTS_TOLERANCE_MS;
				if (dueResults) {
					items += await fetchResults(context, t, at);
					state.resultsAt = at;
				} else items++;
				setJson(db, liveKey(t.id), state, at);
			} catch (error) {
				if (isLichessError(error) && (error.kind === 'paused' || error.kind === 'aborted'))
					throw error;
				failedItems++;
				firstError ??= error;
			}
		}
		if (items === 0 && failedItems > 0) throw firstError;
		return { items, failedItems };
	}
};
