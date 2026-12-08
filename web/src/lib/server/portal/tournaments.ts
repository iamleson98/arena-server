import { and, asc, desc, eq, inArray, sql } from 'drizzle-orm';
import type { Db } from '../db/connection.ts';
import { seasonStanding, tournament, tournamentResult } from '../db/schema.ts';
import { pointsDenominator, type BreakdownEntry } from '../season/index.ts';
import { seasonConfig } from '../standings/loader.ts';
import {
	STATUSES_OF,
	cardOf,
	conditionsOf,
	dataAge,
	pageOf,
	pagingOf,
	phaseOf,
	pickSeason,
	displayNames,
	refOf,
	resultCount,
	seasonSummary
} from './common.ts';
import type {
	TournamentCard,
	TournamentListModel,
	TournamentModel,
	TournamentPhase,
	TournamentResultRow
} from './types.ts';

export interface TournamentListQuery {
	/** Defaults to the season the site is about. */
	seasonId?: string;
	/** One phase, or all of them. */
	status?: TournamentPhase | 'all';
	perf?: string;
	kind?: 'arena' | 'swiss';
	page?: number;
	pageSize?: number;
}

/** Running tournaments first, then upcoming (soonest first); at most `limit`. */
export function nextTournaments(db: Db, seasonId: string, limit: number): TournamentCard[] {
	const rows = (status: string) =>
		db
			.select({ t: tournament, players: resultCount })
			.from(tournament)
			.where(and(eq(tournament.seasonId, seasonId), eq(tournament.status, status)))
			.orderBy(asc(tournament.startsAt), asc(tournament.id))
			.limit(limit)
			.all();
	return [...rows('started'), ...rows('created')]
		.slice(0, limit)
		.map(({ t, players }) => cardOf(t, players));
}

/**
 * Tournaments of a season by phase, newest or soonest first: upcoming ascending, the rest
 * descending. Cancelled and terminated ones are their own phase.
 */
export function getTournamentList(
	db: Db,
	query: TournamentListQuery = {},
	now: number = Date.now()
): TournamentListModel {
	const row = pickSeason(db, query.seasonId);
	if (!row) {
		return {
			serverNow: now,
			season: null,
			items: [],
			paging: { page: 1, pageSize: 25, total: 0 },
			perfs: [],
			counts: { upcoming: 0, running: 0, finished: 0, cancelled: 0 },
			data: dataAge(db, now, null)
		};
	}
	const window = pageOf(query.page, query.pageSize);
	const phase = query.status ?? 'all';
	const where = and(
		eq(tournament.seasonId, row.id),
		phase === 'all' ? undefined : inArray(tournament.status, [...STATUSES_OF[phase]]),
		query.perf === undefined ? undefined : eq(tournament.perf, query.perf),
		query.kind === undefined ? undefined : eq(tournament.kind, query.kind)
	);
	const total =
		db
			.select({ n: sql<number>`count(*)` })
			.from(tournament)
			.where(where)
			.get()?.n ?? 0;
	const items = db
		.select({ t: tournament, players: resultCount })
		.from(tournament)
		.where(where)
		.orderBy(
			phase === 'upcoming' || phase === 'running'
				? asc(tournament.startsAt)
				: desc(tournament.startsAt),
			asc(tournament.id)
		)
		.limit(window.pageSize)
		.offset(window.offset)
		.all()
		.map(({ t, players }) => cardOf(t, players));
	const counts = { upcoming: 0, running: 0, finished: 0, cancelled: 0 };
	for (const s of db
		.select({ status: tournament.status, n: sql<number>`count(*)` })
		.from(tournament)
		.where(eq(tournament.seasonId, row.id))
		.groupBy(tournament.status)
		.all()) {
		counts[phaseOf(s.status)] += s.n;
	}
	const perfs = db
		.selectDistinct({ perf: tournament.perf })
		.from(tournament)
		.where(eq(tournament.seasonId, row.id))
		.all()
		.flatMap((p) => (p.perf === null ? [] : [p.perf]))
		.sort();
	return {
		serverNow: now,
		season: seasonSummary(row),
		items,
		paging: pagingOf(window, total),
		perfs,
		counts,
		data: dataAge(db, now, row.id)
	};
}

/** One tournament by our id or Lichess's: results as mirrored, plus the season points earned here. */
export function getTournament(
	db: Db,
	id: string,
	options: { page?: number; pageSize?: number } = {},
	now: number = Date.now()
): TournamentModel | null {
	const found =
		db.select().from(tournament).where(eq(tournament.id, id)).get() ??
		db.select().from(tournament).where(eq(tournament.lichessId, id)).get();
	if (!found) return null;
	const window = pageOf(options.page, options.pageSize, 50);
	const stats = db
		.select({
			n: sql<number>`count(*)`,
			finals: sql<number>`coalesce(sum(${tournamentResult.final}), 0)`,
			at: sql<number | null>`max(${tournamentResult.fetchedAt})`
		})
		.from(tournamentResult)
		.where(eq(tournamentResult.tournamentId, found.id))
		.get() ?? { n: 0, finals: 0, at: null };
	const rows = db
		.select()
		.from(tournamentResult)
		.where(eq(tournamentResult.tournamentId, found.id))
		.orderBy(asc(tournamentResult.lichessRank), asc(tournamentResult.userId))
		.limit(window.pageSize)
		.offset(window.offset)
		.all();
	const ids = rows.map((r) => r.userId);
	const refs = displayNames(db, ids);
	const seasonRow = found.seasonId ? pickSeason(db, found.seasonId) : undefined;
	// Points come from the official standings' breakdown (finished, finalised tournaments only).
	const earned = new Map<number, BreakdownEntry>();
	if (seasonRow && ids.length > 0) {
		for (const s of db
			.select({ userId: seasonStanding.userId, breakdown: seasonStanding.breakdown })
			.from(seasonStanding)
			.where(
				and(eq(seasonStanding.seasonId, seasonRow.id), inArray(seasonStanding.userId, ids))
			)
			.all()) {
			const entry = (s.breakdown as BreakdownEntry[]).find(
				(b) => b.tournamentId === found.id
			);
			if (entry) earned.set(s.userId, entry);
		}
	}
	const den = seasonRow ? pointsDenominator(seasonConfig(seasonRow)) : null;
	const results: TournamentResultRow[] = rows.map((r) => {
		const entry = earned.get(r.userId);
		const scored = entry !== undefined && den !== null;
		return {
			...refOf(refs, r.userId),
			rank: r.lichessRank,
			score: r.score,
			performance: r.performance,
			rating: r.rating,
			gamesPlayed: r.gamesPlayed,
			played: !r.absent && (r.gamesPlayed === null || r.gamesPlayed > 0),
			final: r.final,
			pointsNum: scored ? entry.pointsNum : null,
			points: scored ? entry.pointsNum / den : null,
			counted: scored ? entry.counted : null,
			notCountedReason: scored ? (entry.reason ?? null) : null
		};
	});
	return {
		serverNow: now,
		tournament: {
			...cardOf(found, stats.n),
			conditions: conditionsOf(found.conditions)
		},
		pointsDen: den,
		final: stats.n > 0 && stats.finals === stats.n,
		results,
		paging: pagingOf(window, stats.n),
		resultsFetchedAt: stats.at,
		data: dataAge(db, now, found.seasonId)
	};
}
