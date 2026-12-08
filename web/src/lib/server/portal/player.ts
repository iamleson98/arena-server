import { and, asc, desc, eq, inArray, isNull, sql } from 'drizzle-orm';
import type { Db } from '../db/connection.ts';
import {
	season,
	seasonParticipant,
	seasonStanding,
	tournament,
	trophy,
	user
} from '../db/schema.ts';
import { pointsDenominator, type BreakdownEntry } from '../season/index.ts';
import { currentSeason } from '../standings/api.ts';
import { seasonConfig } from '../standings/loader.ts';
import { isGamePerf } from '../sync/jobs/userProfiles.ts';
import { dataAge } from './common.ts';
import type { PlayerModel, PlayerResult, TrophyView } from './types.ts';

const toNumber = (value: unknown): number | null =>
	typeof value === 'number' && Number.isFinite(value) ? value : null;

/** Only Lichess public data: ratings of real game perfs, never the `ratedGames`/`peak90.*` bookkeeping. */
function publicRatings(ratings: Record<string, unknown> | null): PlayerModel['ratings'] {
	return Object.entries(ratings ?? {})
		.flatMap(([perf, value]) => {
			const rating = toNumber(value);
			return isGamePerf(perf) && rating !== null && rating > 0 ? [{ perf, rating }] : [];
		})
		.sort((a, b) => (a.perf < b.perf ? -1 : 1));
}

/**
 * The public profile of a player by Lichess id or username (case-insensitive). Only active
 * participants and trophy holders have one; everyone else (pending, removed, disqualified, unknown)
 * gets null, so a profile never reveals an exclusion or a reason.
 */
export function getPlayer(
	db: Db,
	idOrUsername: string,
	now: number = Date.now()
): PlayerModel | null {
	const key = idOrUsername.trim().toLowerCase();
	if (key === '' || key.length > 64) return null;
	const found =
		db.select().from(user).where(eq(user.lichessId, key)).get() ??
		db
			.select()
			.from(user)
			.where(sql`lower(${user.username}) = ${key}`)
			.get();
	if (!found) return null;

	const memberships = db
		.select({ season, joinedAt: seasonParticipant.joinedAt, band: seasonParticipant.band })
		.from(seasonParticipant)
		.innerJoin(season, eq(season.id, seasonParticipant.seasonId))
		.where(
			and(
				eq(seasonParticipant.userId, found.lichessId),
				eq(seasonParticipant.status, 'active')
			)
		)
		.orderBy(desc(season.startsAt))
		.all();
	const trophies: TrophyView[] = db
		.select({
			seasonId: trophy.seasonId,
			seasonName: season.name,
			rank: trophy.rank,
			shared: trophy.shared,
			awardedAt: trophy.awardedAt
		})
		.from(trophy)
		.innerJoin(season, eq(season.id, trophy.seasonId))
		.where(and(eq(trophy.userId, found.lichessId), isNull(trophy.revokedAt)))
		.orderBy(desc(trophy.awardedAt), asc(trophy.rank))
		.all();
	if (memberships.length === 0 && trophies.length === 0) return null;

	const current = currentSeason(db);
	const shown = memberships.find((m) => m.season.id === current?.id) ?? memberships[0];
	let seasonBlock: PlayerModel['season'] = null;
	if (shown) {
		const standing = db
			.select()
			.from(seasonStanding)
			.where(
				and(
					eq(seasonStanding.seasonId, shown.season.id),
					eq(seasonStanding.userId, found.lichessId)
				)
			)
			.get();
		const den = pointsDenominator(seasonConfig(shown.season));
		const breakdown = (standing?.breakdown ?? []) as BreakdownEntry[];
		const names = new Map(
			breakdown.length === 0
				? []
				: db
						.select({
							id: tournament.id,
							lichessId: tournament.lichessId,
							name: tournament.name
						})
						.from(tournament)
						.where(
							inArray(
								tournament.id,
								breakdown.map((b) => b.tournamentId)
							)
						)
						.all()
						.map((t) => [t.id, t] as const)
		);
		const results: PlayerResult[] = breakdown.map((b) => ({
			tournamentId: b.tournamentId,
			lichessId: names.get(b.tournamentId)?.lichessId ?? b.tournamentId,
			name: names.get(b.tournamentId)?.name ?? b.tournamentId,
			kind: b.kind,
			startsAt: b.startsAt,
			rank: b.rank,
			field: b.field,
			pointsNum: b.pointsNum,
			points: b.pointsNum / den,
			counted: b.counted,
			notCountedReason: b.reason ?? null
		}));
		seasonBlock = {
			seasonId: shown.season.id,
			seasonName: shown.season.name,
			band: shown.band,
			rank: standing?.rank ?? null,
			pointsNum: Math.round((standing?.points ?? 0) * den),
			points: standing?.points ?? 0,
			pointsDen: den,
			countedCount: results.filter((r) => r.counted).length,
			results,
			computedAt: standing?.computedAt ?? null
		};
	}
	return {
		serverNow: now,
		userId: found.lichessId,
		username: found.username,
		title: found.title,
		lichessUrl: `https://lichess.org/@/${found.username}`,
		ratings: publicRatings(found.ratings),
		joinedAt: memberships.length > 0 ? Math.min(...memberships.map((m) => m.joinedAt)) : null,
		season: seasonBlock,
		trophies,
		data: dataAge(db, now, shown?.season.id ?? null)
	};
}
