import { createHash } from 'node:crypto';
import { asc, count, eq, inArray, max } from 'drizzle-orm';
import { z } from 'zod';
import type { Db } from '../db/connection.ts';
import { season, seasonLive, seasonStanding, user } from '../db/schema.ts';
import { pointsDenominator } from '../season/index.ts';
import { getSyncHealth } from '../sync/health.ts';
import { seasonConfig, type SeasonRow } from './loader.ts';
import type { LivePayload } from './writer.ts';

export const LIVE_CACHE_CONTROL = 'public, s-maxage=5, stale-while-revalidate=10';
const JSON_HEADERS = { 'content-type': 'application/json; charset=utf-8' } as const;
/** Jobs whose lag makes the numbers stale: discovery, the live board and the authoritative re-syncs. */
const FRESHNESS_JOBS = new Set(['tournaments_discover', 'tournament_live', 'tournament_finalize']);
const SYNC_MEMO_MS = 2000;

export const PageQuery = z.object({
	limit: z.coerce.number().int().min(1).max(100).default(10),
	page: z.coerce.number().int().min(1).max(1000).default(1)
});
export type PageQuery = z.infer<typeof PageQuery>;

export interface SeasonView {
	id: string;
	name: string;
	status: string;
	startsAt: number;
	endsAt: number;
	frozenAt: number | null;
	reviewEndsAt: number | null;
}

export interface SyncSummary {
	available: boolean;
	state: string;
	/** Past three times the cadence of discovery, live or finalize, or health unreadable. */
	stale: boolean;
	lanePausedUntil: number | null;
	/** Age of the last successful live fetch; null before the first. */
	liveLagMs: number | null;
}

const seasonView = (row: SeasonRow): SeasonView => ({
	id: row.id,
	name: row.name,
	status: row.status,
	startsAt: row.startsAt,
	endsAt: row.endsAt,
	frozenAt: row.frozenAt,
	reviewEndsAt: row.reviewEndsAt
});

/** The season the site is about: the newest one not final yet, else the newest. */
export function currentSeason(db: Db): SeasonRow | undefined {
	const all = db.select().from(season).orderBy(asc(season.startsAt)).all().reverse();
	return all.find((s) => s.status !== 'final') ?? all[0];
}

const memo = new WeakMap<Db, { at: number; value: SyncSummary }>();

/** Sync lag for the public endpoints, memoised for 2 s so polling clients never multiply the queries. */
export function syncSummary(db: Db, now: number): SyncSummary {
	const cached = memo.get(db);
	if (cached && now >= cached.at && now - cached.at < SYNC_MEMO_MS) return cached.value;
	const health = getSyncHealth({ db, now });
	const jobs = health.jobs.filter((j) => FRESHNESS_JOBS.has(j.name) && j.enabled);
	const value: SyncSummary = {
		available: health.available,
		state: health.sync.state,
		stale: !health.available || jobs.some((j) => j.stale),
		lanePausedUntil: health.lanePausedUntil,
		liveLagMs: health.jobs.find((j) => j.name === 'tournament_live')?.lagMs ?? null
	};
	memo.set(db, { at: now, value });
	return value;
}

const respond = (body: unknown, status: number, headers: Record<string, string>): Response =>
	new Response(JSON.stringify(body), { status, headers: { ...JSON_HEADERS, ...headers } });

const ageOf = (at: number | null, now: number): number | null =>
	at === null ? null : Math.max(0, now - at);

/** True when `If-None-Match` (a list, possibly weak) names the current ETag. */
const matches = (header: string | null, etag: string): boolean =>
	header !== null &&
	header
		.split(',')
		.map((v) => v.trim().replace(/^W\//, ''))
		.some((v) => v === etag || v === '*');

const nameMap = (db: Db, ids: readonly string[]) =>
	new Map(
		ids.length === 0
			? []
			: db
					.select({ id: user.lichessId, username: user.username, title: user.title })
					.from(user)
					.where(inArray(user.lichessId, [...ids]))
					.all()
					.map((u) => [u.id, u] as const)
	);

/**
 * `GET /api/live/standings`: the official top rows plus the live projection (provisional, never
 * official), one small cacheable body for every viewer: no cookies, no personal data.
 * Numerators are exact over `pointsDen`; ages are relative to `serverNow`.
 */
export function liveStandingsResponse(
	db: Db,
	url: URL,
	ifNoneMatch: string | null,
	now: number
): Response {
	const query = PageQuery.safeParse(Object.fromEntries(url.searchParams));
	if (!query.success) {
		return respond(
			{ error: 'invalid_query', issues: query.error.issues.map((i) => i.message) },
			400,
			{
				'cache-control': 'no-store'
			}
		);
	}
	const { limit, page } = query.data;
	const offset = (page - 1) * limit;
	const row = currentSeason(db);
	const sync = syncSummary(db, now);
	let data: Record<string, unknown>;
	let age: Record<string, number | null>;
	if (!row) {
		data = {
			season: null,
			pointsDen: null,
			official: null,
			live: null,
			sync: { available: sync.available, state: sync.state, stale: sync.stale }
		};
		age = { official: null, live: null, liveSource: null, syncLag: sync.liveLagMs };
	} else {
		const official = db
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
			.offset(offset)
			.all();
		const stats = db
			.select({ total: count(), at: max(seasonStanding.computedAt) })
			.from(seasonStanding)
			.where(eq(seasonStanding.seasonId, row.id))
			.get();
		const liveRow =
			row.status === 'live' || row.status === 'closing'
				? db.select().from(seasonLive).where(eq(seasonLive.seasonId, row.id)).get()
				: undefined;
		const live = liveRow?.payload as LivePayload | undefined;
		const liveRows = live ? live.rows.slice(offset, offset + limit) : [];
		const names = nameMap(db, [
			...official.map((r) => r.userId),
			...liveRows.map((r) => r.userId)
		]);
		const who = (userId: string) => ({
			userId,
			username: names.get(userId)?.username ?? userId,
			title: names.get(userId)?.title ?? null
		});
		const pointsDen = live?.pointsDen ?? pointsDenominator(seasonConfig(row));
		data = {
			season: seasonView(row),
			pointsDen,
			official: {
				computedAt: stats?.at ?? null,
				total: stats?.total ?? 0,
				page,
				limit,
				rows: official.map((r) => ({
					rank: r.rank,
					...who(r.userId),
					pointsNum: Math.round(r.points * pointsDen),
					countedCount: r.breakdown.filter((b) => (b as { counted?: boolean }).counted)
						.length
				}))
			},
			live: live
				? {
						computedAt: live.computedAt,
						sourceAt: live.sourceAt,
						provisionalTournamentIds: live.provisionalTournamentIds,
						total: live.total,
						page,
						limit,
						rows: liveRows.map((r) => ({ ...r, ...who(r.userId) }))
					}
				: null,
			sync: { available: sync.available, state: sync.state, stale: sync.stale }
		};
		age = {
			official: ageOf(stats?.at ?? null, now),
			live: ageOf(live?.computedAt ?? null, now),
			liveSource: ageOf(live?.sourceAt ?? null, now),
			syncLag: sync.liveLagMs
		};
	}
	// The ETag covers the data only: `serverNow` and the ages change every second.
	const etag = `"${createHash('sha256').update(JSON.stringify(data)).digest('hex').slice(0, 32)}"`;
	const headers = { 'cache-control': LIVE_CACHE_CONTROL, etag };
	if (matches(ifNoneMatch, etag)) return new Response(null, { status: 304, headers });
	return respond({ ...data, serverNow: now, age }, 200, headers);
}

/** `GET /api/season/status`: the lifecycle state the countdown polls; never cached. */
export function seasonStatusResponse(db: Db, now: number): Response {
	const row = currentSeason(db);
	const sync = syncSummary(db, now);
	return respond(
		{
			serverNow: now,
			season: row ? seasonView(row) : null,
			sync: {
				available: sync.available,
				state: sync.state,
				stale: sync.stale,
				lagMs: sync.liveLagMs,
				lanePausedUntil: sync.lanePausedUntil
			}
		},
		200,
		{ 'cache-control': 'no-store' }
	);
}
