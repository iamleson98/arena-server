import { and, asc, desc, eq, inArray, isNull } from 'drizzle-orm';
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
import { NAME_MAX_CHARS, nameKey, normaliseName } from '../auth/names.ts';
import { dataAge } from './common.ts';
import type { PlayerResult, PlayerSeasonModel, TrophyView } from './types.ts';

/**
 * A player's season standing, tournament results and trophies, by display name
 * (case-insensitive), for their own `/me` page until the standings mirror replaces the Lichess
 * tournaments. Only active participants and trophy holders have one; everyone else gets null.
 */
export function getPlayerSeason(
	db: Db,
	name: string,
	now: number = Date.now()
): PlayerSeasonModel | null {
	const wanted = normaliseName(name);
	if (wanted === '' || [...wanted].length > NAME_MAX_CHARS) return null;
	const found = db
		.select({ id: user.id, displayName: user.displayName })
		.from(user)
		.where(eq(user.nameKey, nameKey(wanted)))
		.get();
	if (!found) return null;

	const memberships = db
		.select({ season, joinedAt: seasonParticipant.joinedAt })
		.from(seasonParticipant)
		.innerJoin(season, eq(season.id, seasonParticipant.seasonId))
		.where(and(eq(seasonParticipant.userId, found.id), eq(seasonParticipant.status, 'active')))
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
		.where(and(eq(trophy.userId, found.id), isNull(trophy.revokedAt)))
		.orderBy(desc(trophy.awardedAt), asc(trophy.rank))
		.all();
	if (memberships.length === 0 && trophies.length === 0) return null;

	const current = currentSeason(db);
	const shown = memberships.find((m) => m.season.id === current?.id) ?? memberships[0];
	let seasonBlock: PlayerSeasonModel['season'] = null;
	if (shown) {
		const standing = db
			.select()
			.from(seasonStanding)
			.where(
				and(
					eq(seasonStanding.seasonId, shown.season.id),
					eq(seasonStanding.userId, found.id)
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
		name: found.displayName,
		joinedAt: memberships.length > 0 ? Math.min(...memberships.map((m) => m.joinedAt)) : null,
		season: seasonBlock,
		trophies,
		data: dataAge(db, now, shown?.season.id ?? null)
	};
}
