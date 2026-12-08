import { and, asc, desc, eq, inArray, isNull } from 'drizzle-orm';
import type { Db } from '../db/connection.ts';
import { season, seasonLive, seasonParticipant, seasonStanding, trophy } from '../db/schema.ts';
import { pointsDenominator } from '../season/index.ts';
import { seasonConfig, type SeasonRow } from '../standings/loader.ts';
import type { LivePayload } from '../standings/writer.ts';
import { playerRefs, refOf } from './common.ts';
import type { ChampionSeason, PodiumPreview, RankedPlayer } from './types.ts';

/** The live projection payload, only while it can be current (live or closing season). */
export function liveOf(db: Db, row: SeasonRow): LivePayload | undefined {
	if (row.status !== 'live' && row.status !== 'closing') return undefined;
	const stored = db.select().from(seasonLive).where(eq(seasonLive.seasonId, row.id)).get();
	return stored?.payload as LivePayload | undefined;
}

export const pointsDenOf = (row: SeasonRow, live: LivePayload | undefined): number =>
	live?.pointsDen ?? pointsDenominator(seasonConfig(row));

/** Participant bands of the given users (the band is fixed at joining). */
export function bandsByUser(
	db: Db,
	seasonId: string,
	userIds: readonly string[]
): Map<string, string | null> {
	if (userIds.length === 0) return new Map();
	return new Map(
		db
			.select({ userId: seasonParticipant.userId, band: seasonParticipant.band })
			.from(seasonParticipant)
			.where(
				and(
					eq(seasonParticipant.seasonId, seasonId),
					inArray(seasonParticipant.userId, [...userIds])
				)
			)
			.all()
			.map((p) => [p.userId, p.band] as const)
	);
}

/**
 * The first `limit` ranked players: the live projection's order while one runs (rank delta against
 * the last official computation, provisional flags), else the official rows.
 */
export function topRanked(
	db: Db,
	row: SeasonRow,
	live: LivePayload | undefined,
	limit: number
): RankedPlayer[] {
	const den = pointsDenOf(row, live);
	if (live && live.rows.length > 0) {
		const rows = live.rows.slice(0, limit);
		const ids = rows.map((r) => r.userId);
		const refs = playerRefs(db, ids);
		const bands = bandsByUser(db, row.id, ids);
		return rows.map((r) => ({
			...refOf(refs, r.userId),
			rank: r.rank,
			officialRank: r.officialRank,
			pointsNum: r.pointsIfEndedNowNum,
			points: r.pointsIfEndedNowNum / den,
			countedCount: r.countedCount,
			band: bands.get(r.userId) ?? null,
			provisional: r.provisional,
			rankDelta: r.officialRank === null ? null : r.officialRank - r.rank
		}));
	}
	const rows = db
		.select({
			rank: seasonStanding.rank,
			userId: seasonStanding.userId,
			points: seasonStanding.points,
			breakdown: seasonStanding.breakdown
		})
		.from(seasonStanding)
		.where(eq(seasonStanding.seasonId, row.id))
		.orderBy(asc(seasonStanding.rank), asc(seasonStanding.userId))
		.limit(limit)
		.all();
	const ids = rows.map((r) => r.userId);
	const refs = playerRefs(db, ids);
	const bands = bandsByUser(db, row.id, ids);
	return rows.map((r) => ({
		...refOf(refs, r.userId),
		rank: r.rank,
		officialRank: r.rank,
		pointsNum: Math.round(r.points * den),
		points: r.points,
		countedCount: r.breakdown.filter((b) => (b as { counted?: boolean }).counted).length,
		band: bands.get(r.userId) ?? null,
		provisional: false,
		rankDelta: null
	}));
}

/** Non-revoked trophies of final seasons, newest season first, at most `limit` seasons. */
export function championSeasons(db: Db, limit?: number): ChampionSeason[] {
	const trophies = db
		.select({
			seasonId: trophy.seasonId,
			seasonName: season.name,
			endsAt: season.endsAt,
			userId: trophy.userId,
			rank: trophy.rank,
			shared: trophy.shared,
			awardedAt: trophy.awardedAt
		})
		.from(trophy)
		.innerJoin(season, eq(season.id, trophy.seasonId))
		.where(and(isNull(trophy.revokedAt), eq(season.status, 'final')))
		.orderBy(desc(season.endsAt), asc(season.id), asc(trophy.rank), asc(trophy.userId))
		.all();
	const bySeason = new Map<string, ChampionSeason>();
	for (const t of trophies) {
		if (!bySeason.has(t.seasonId) && limit !== undefined && bySeason.size >= limit) continue;
		const entry = bySeason.get(t.seasonId) ?? {
			seasonId: t.seasonId,
			seasonName: t.seasonName,
			endsAt: t.endsAt,
			places: []
		};
		entry.places.push({
			userId: t.userId,
			username: t.userId,
			title: null,
			rank: t.rank,
			shared: t.shared,
			points: null,
			awardedAt: t.awardedAt
		});
		bySeason.set(t.seasonId, entry);
	}
	const seasons = [...bySeason.values()];
	const refs = playerRefs(
		db,
		seasons.flatMap((s) => s.places.map((p) => p.userId))
	);
	for (const s of seasons) {
		const points = new Map(
			db
				.select({ userId: seasonStanding.userId, points: seasonStanding.points })
				.from(seasonStanding)
				.where(
					and(
						eq(seasonStanding.seasonId, s.seasonId),
						inArray(
							seasonStanding.userId,
							s.places.map((p) => p.userId)
						)
					)
				)
				.all()
				.map((p) => [p.userId, p.points] as const)
		);
		s.places = s.places.map((p) => ({
			...p,
			...refOf(refs, p.userId),
			points: points.get(p.userId) ?? null
		}));
	}
	return seasons;
}

/** The three best now: the final trophies, else the projection's top 3, else the official top 3. */
export function podiumPreview(
	db: Db,
	row: SeasonRow,
	live: LivePayload | undefined
): PodiumPreview {
	if (row.status === 'final') {
		const champions = championSeasons(db).find((s) => s.seasonId === row.id);
		if (champions && champions.places.length > 0) {
			const den = pointsDenOf(row, undefined);
			return {
				provisional: false,
				source: 'final',
				places: champions.places.map((p) => ({
					userId: p.userId,
					username: p.username,
					title: p.title,
					place: p.rank,
					shared: p.shared,
					rank: p.rank,
					officialRank: p.rank,
					pointsNum: Math.round((p.points ?? 0) * den),
					points: p.points ?? 0,
					countedCount: 0,
					band: null,
					provisional: false,
					rankDelta: null
				}))
			};
		}
	}
	const top = topRanked(db, row, live, 3);
	return {
		provisional: row.status !== 'final',
		source: top.length === 0 ? 'none' : live && live.rows.length > 0 ? 'live' : 'official',
		places: top.map((p, i) => ({ ...p, place: i + 1, shared: false }))
	};
}
