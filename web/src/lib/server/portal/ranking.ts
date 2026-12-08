import { and, asc, desc, eq, inArray, isNull } from 'drizzle-orm';
import type { Db } from '../db/connection.ts';
import { season, seasonLive, seasonStanding, trophy } from '../db/schema.ts';
import { pointsDenominator } from '../season/index.ts';
import { seasonConfig, type SeasonRow } from '../standings/loader.ts';
import type { LivePayload } from '../standings/writer.ts';
import { displayNames, refOf } from './common.ts';
import { memo } from './memo.ts';
import type { ChampionSeason, PodiumPreview, RankedPlayer } from './types.ts';

/**
 * The live projection payload, only while it can be current (live or closing season). The parsed
 * payload is memoised by `(season, computed_at)`: a request reads one integer, a new projection
 * (new `computed_at`) is parsed once.
 */
export function liveOf(db: Db, row: SeasonRow): LivePayload | undefined {
	if (row.status !== 'live' && row.status !== 'closing') return undefined;
	const stored = db
		.select({ at: seasonLive.computedAt })
		.from(seasonLive)
		.where(eq(seasonLive.seasonId, row.id))
		.get();
	if (!stored) return undefined;
	return memo(
		db,
		'live',
		`${row.id}:${stored.at}`,
		() =>
			db
				.select({ payload: seasonLive.payload })
				.from(seasonLive)
				// the version keyed on: a projection written in between is read by the next request
				.where(and(eq(seasonLive.seasonId, row.id), eq(seasonLive.computedAt, stored.at)))
				.get()?.payload as LivePayload | undefined
	);
}

/**
 * What a memoised season read depends on: the season row (status, standings revision, bumped by
 * every write of the official rows) and the live projection's `computed_at`. One indexed lookup.
 */
export function seasonVersion(db: Db, row: SeasonRow | undefined): string {
	if (!row) return 'none';
	const live = db
		.select({ at: seasonLive.computedAt })
		.from(seasonLive)
		.where(eq(seasonLive.seasonId, row.id))
		.get();
	return `${row.id}:${row.status}:${row.standingsRev}:${live?.at ?? ''}`;
}

export const pointsDenOf = (row: SeasonRow, live: LivePayload | undefined): number =>
	live?.pointsDen ?? pointsDenominator(seasonConfig(row));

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
		const refs = displayNames(db, ids);
		return rows.map((r) => ({
			...refOf(refs, r.userId),
			rank: r.rank,
			officialRank: r.officialRank,
			pointsNum: r.pointsIfEndedNowNum,
			points: r.pointsIfEndedNowNum / den,
			countedCount: r.countedCount,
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
	const refs = displayNames(db, ids);
	return rows.map((r) => ({
		...refOf(refs, r.userId),
		rank: r.rank,
		officialRank: r.rank,
		pointsNum: Math.round(r.points * den),
		points: r.points,
		countedCount: r.breakdown.filter((b) => (b as { counted?: boolean }).counted).length,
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
	const names = displayNames(
		db,
		trophies.map((t) => t.userId)
	);
	const points = new Map<string, number>();
	const seasonIds = [...new Set(trophies.map((t) => t.seasonId))];
	if (seasonIds.length > 0) {
		for (const p of db
			.select({
				seasonId: seasonStanding.seasonId,
				userId: seasonStanding.userId,
				points: seasonStanding.points
			})
			.from(seasonStanding)
			.where(
				and(
					inArray(seasonStanding.seasonId, seasonIds),
					inArray(seasonStanding.userId, [...names.keys()])
				)
			)
			.all()) {
			points.set(`${p.seasonId}:${p.userId}`, p.points);
		}
	}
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
			...refOf(names, t.userId),
			rank: t.rank,
			shared: t.shared,
			points: points.get(`${t.seasonId}:${t.userId}`) ?? null,
			awardedAt: t.awardedAt
		});
		bySeason.set(t.seasonId, entry);
	}
	return [...bySeason.values()];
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
					name: p.name,
					place: p.rank,
					shared: p.shared,
					rank: p.rank,
					officialRank: p.rank,
					pointsNum: Math.round((p.points ?? 0) * den),
					points: p.points ?? 0,
					countedCount: 0,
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
