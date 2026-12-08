import { and, eq, sql } from 'drizzle-orm';
import type { Db } from '../db/connection.ts';
import { seasonParticipant, tournament } from '../db/schema.ts';
import { listActive } from '../participation/announcements.ts';
import { listPublic } from '../sponsors/service.ts';
import { dataAge, phaseOf, pickSeason } from './common.ts';
import { championSeasons, liveOf, podiumPreview, pointsDenOf, topRanked } from './ranking.ts';
import { getSeasonBanner } from './season.ts';
import { nextTournaments } from './tournaments.ts';
import type { HomeCounts, HomeModel } from './types.ts';

export const HOME_TOP_ROWS = 10;
export const HOME_NEXT_TOURNAMENTS = 6;
export const HOME_CHAMPION_SEASONS = 5;

/** Everything the home page shows, from the mirror: no Lichess call, no session, no PII. */
export function getHome(db: Db, now: number = Date.now()): HomeModel {
	const row = pickSeason(db);
	const banner = getSeasonBanner(db, now);
	const base = {
		serverNow: now,
		banner,
		sponsors: listPublic(db, now),
		announcements: listActive(db, now),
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
