import { and, asc, eq, sql } from 'drizzle-orm';
import type { Db } from '../db/connection.ts';
import type { SeasonRow } from '../standings/loader.ts';
import { seasonParticipant, tournament } from '../db/schema.ts';
import { listPublic } from '../sponsors/service.ts';
import { cardOf, dataAge, phaseOf, pickSeason, resultCount } from './common.ts';
import { memo } from './memo.ts';
import {
	championSeasons,
	liveOf,
	podiumPreview,
	pointsDenOf,
	seasonVersion,
	topRanked
} from './ranking.ts';
import type { HomeCounts, HomeModel, TournamentCard } from './types.ts';

export const HOME_TOP_ROWS = 10;
export const HOME_NEXT_TOURNAMENTS = 6;

/** Running tournaments first, then upcoming (soonest first); at most `limit`. */
function nextTournaments(db: Db, seasonId: string, limit: number): TournamentCard[] {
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
export const HOME_CHAMPION_SEASONS = 5;

/** How long one home model serves every request: the origin builds it at most once a second. */
export const HOME_MEMO_TTL_MS = 1000;

/**
 * Everything the home page shows, from the mirror: no Lichess call, no session, no PII. The season
 * banner and the announcement come with the layout's shell. Memoised for a second and keyed by the
 * season's version (status, standings revision, projection); `serverNow` is the request's own.
 */
export function getHome(db: Db, now: number = Date.now()): HomeModel {
	const row = pickSeason(db);
	const model = memo(db, 'home', seasonVersion(db, row), () => buildHome(db, row, now), {
		now,
		ttlMs: HOME_MEMO_TTL_MS
	});
	return { ...model, serverNow: now };
}

function buildHome(db: Db, row: SeasonRow | undefined, now: number): Omit<HomeModel, 'serverNow'> {
	const base = {
		sponsors: listPublic(db, now),
		champions: championSeasons(db, HOME_CHAMPION_SEASONS)
	};
	if (!row) {
		return {
			...base,
			pointsDen: null,
			podiumPreview: { provisional: true, source: 'none', places: [] },
			topRows: [],
			nextTournaments: [],
			counts: { participants: 0, upcoming: 0, running: 0, finished: 0 },
			data: dataAge(db, now, null)
		};
	}
	const live = liveOf(db, row);
	const counts: HomeCounts = {
		participants:
			db
				.select({ n: sql<number>`count(*)` })
				.from(seasonParticipant)
				.where(
					and(
						eq(seasonParticipant.seasonId, row.id),
						eq(seasonParticipant.status, 'active')
					)
				)
				.get()?.n ?? 0,
		upcoming: 0,
		running: 0,
		finished: 0
	};
	for (const s of db
		.select({ status: tournament.status, n: sql<number>`count(*)` })
		.from(tournament)
		.where(eq(tournament.seasonId, row.id))
		.groupBy(tournament.status)
		.all()) {
		const phase = phaseOf(s.status);
		if (phase !== 'cancelled') counts[phase] += s.n;
	}
	return {
		...base,
		pointsDen: pointsDenOf(row, live),
		podiumPreview: podiumPreview(db, row, live),
		topRows: topRanked(db, row, live, HOME_TOP_ROWS),
		nextTournaments: nextTournaments(db, row.id, HOME_NEXT_TOURNAMENTS),
		counts,
		data: dataAge(db, now, row.id)
	};
}
