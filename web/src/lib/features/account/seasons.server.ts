import { and, desc, eq } from 'drizzle-orm';
import type { Db } from '#lib/server/db/connection.js';
import { season, seasonParticipant } from '#lib/server/db/schema.js';
import { pickSeason } from '#lib/server/portal/common.js';
import type { SeasonRow } from '#lib/server/standings/loader.js';

// Which season an account action is about. "The current season" (the newest one that is not final)
// is where a NEW player joins, but it is not where this player's appeal or exit belongs: when the
// organizer opens the next season while the previous one is in review, the appeal window of the
// previous one is still running (Rules 7.3). The user id always comes from the session.

const isParticipant = (db: Db, seasonId: string, userId: string): boolean =>
	db
		.select({ userId: seasonParticipant.userId })
		.from(seasonParticipant)
		.where(and(eq(seasonParticipant.seasonId, seasonId), eq(seasonParticipant.userId, userId)))
		.get() !== undefined;

/** Where a new player joins. */
export const joinSeasonRow = (db: Db): SeasonRow | undefined => pickSeason(db);

/** The season whose review is running, preferring the one this player took part in. */
export function appealSeasonRow(db: Db, userId: string): SeasonRow | undefined {
	const reviews = db
		.select()
		.from(season)
		.where(eq(season.status, 'review'))
		.orderBy(desc(season.startsAt))
		.all();
	return reviews.find((row) => isParticipant(db, row.id, userId)) ?? reviews[0];
}

const PRIORITY = ['live', 'scheduled', 'closing', 'review'];

/** The not yet final season this player takes part in (live before scheduled before the rest). */
export function participantSeasonRow(db: Db, userId: string): SeasonRow | undefined {
	const mine = db
		.select()
		.from(season)
		.all()
		.filter((row) => PRIORITY.includes(row.status) && isParticipant(db, row.id, userId))
		.sort(
			(a, b) =>
				PRIORITY.indexOf(a.status) - PRIORITY.indexOf(b.status) || b.startsAt - a.startsAt
		);
	return mine[0] ?? pickSeason(db);
}
