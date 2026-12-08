import { createHash } from 'node:crypto';
import { and, asc, count, desc, eq, inArray, max, ne } from 'drizzle-orm';
import { z } from 'zod';
import type { Db } from '../db/connection.ts';
import { memo } from '../portal/memo.ts';
import { season, seasonLive, seasonStanding, user } from '../db/schema.ts';
import { pointsDenominator } from '../season/index.ts';
import { getSyncHealth } from '../sync/health.ts';
import { seasonConfig, type SeasonRow } from './loader.ts';
import type { LivePayload } from './writer.ts';

export const LIVE_CACHE_CONTROL = 'public, s-maxage=5, stale-while-revalidate=10';
const JSON_HEADERS = { 'content-type': 'application/json; charset=utf-8' } as const;
/** Jobs whose lag makes the numbers stale: the official recompute and the live projection. */
const FRESHNESS_JOBS = new Set(['standings_recompute', 'live_projection']);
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
	/** Past three times the cadence of the recompute or the live projection, or health unreadable. */
	stale: boolean;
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

const prepareSeasonQueries = (db: Db) => ({
	open: db
		.select()
		.from(season)
		.where(ne(season.status, 'final'))
		.orderBy(desc(season.startsAt), desc(season.id))
		.limit(1)
		.prepare(),
	newest: db
		.select()
		.from(season)
		.orderBy(desc(season.startsAt), desc(season.id))
		.limit(1)
		.prepare()
});
const seasonQueries = new WeakMap<Db, ReturnType<typeof prepareSeasonQueries>>();

/**
 * The season the site is about: the newest one not final yet, else the newest. Two prepared
 * one-row reads per database (every public request asks), never a scan and sort of every season.
 */
export function currentSeason(db: Db): SeasonRow | undefined {
	let queries = seasonQueries.get(db);
	if (!queries) {
		queries = prepareSeasonQueries(db);
		seasonQueries.set(db, queries);
	}
	return queries.open.get() ?? queries.newest.get();
}

const syncMemo = new WeakMap<Db, { at: number; value: SyncSummary }>();

/** Sync lag for the public endpoints, memoised for 2 s so polling clients never multiply the queries. */
export function syncSummary(db: Db, now: number): SyncSummary {
	const cached = syncMemo.get(db);
	if (cached && now >= cached.at && now - cached.at < SYNC_MEMO_MS) return cached.value;
	const health = getSyncHealth({ db, now });
	const jobs = health.jobs.filter((j) => FRESHNESS_JOBS.has(j.name) && j.enabled);
	const value: SyncSummary = {
		available: health.available,
		state: health.sync.state,
		stale: !health.available || jobs.some((j) => j.stale)
	};
	syncMemo.set(db, { at: now, value });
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

const nameMap = (db: Db, ids: readonly number[]) =>
	new Map(
		ids.length === 0
			? []
			: db
					.select({ id: user.id, name: user.displayName })
					.from(user)
					.where(inArray(user.id, [...ids]))
					.all()
					.map((u) => [u.id, u.name] as const)
	);

/** The cacheable part of a live standings answer: the data, its ETag and when its ages count from. */
interface LiveBody {
	etag: string;
	/** `JSON.stringify(data)`: `serverNow` and the ages are appended per request. */
	json: string;
	at: { official: number | null; live: number | null; liveSource: number | null };
}

/** Short enough that a display name change shows within one edge `s-maxage`. */
export const LIVE_MEMO_TTL_MS = 5000;

function buildLiveBody(
	db: Db,
	row: SeasonRow | undefined,
	stats: { total: number; at: number | null } | undefined,
	liveAt: number | null,
	sync: SyncSummary,
	limit: number,
	page: number
): LiveBody {
	const offset = (page - 1) * limit;
	const syncView = { available: sync.available, state: sync.state, stale: sync.stale };
	let data: Record<string, unknown>;
	let at: LiveBody['at'];
	if (!row) {
		data = { season: null, pointsDen: null, official: null, live: null, sync: syncView };
		at = { official: null, live: null, liveSource: null };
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
		const live =
			liveAt === null
				? undefined
				: (db
						.select({ payload: seasonLive.payload })
						.from(seasonLive)
						.where(
							and(eq(seasonLive.seasonId, row.id), eq(seasonLive.computedAt, liveAt))
						)
						.get()?.payload as LivePayload | undefined);
		const liveRows = live ? live.rows.slice(offset, offset + limit) : [];
		const names = nameMap(db, [
			...official.map((r) => r.userId),
			...liveRows.map((r) => r.userId)
		]);
		// The public name only: the user id never leaves the server.
		const who = (userId: number) => ({ name: names.get(userId) ?? '' });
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
						rows: liveRows.map(({ userId, ...r }) => ({ ...r, ...who(userId) }))
					}
				: null,
			sync: syncView
		};
		at = {
			official: stats?.at ?? null,
			live: live?.computedAt ?? null,
			liveSource: live?.sourceAt ?? null
		};
	}
	const json = JSON.stringify(data);
	// The ETag covers the data only: `serverNow` and the ages change every second.
	const etag = `"${createHash('sha256').update(json).digest('hex').slice(0, 32)}"`;
	return { etag, json, at };
}

/**
 * `GET /api/live/standings`: the official top rows plus the live projection (provisional, never
 * official), one small cacheable body for every viewer: no cookies, no personal data.
 * Numerators are exact over `pointsDen`; ages are relative to `serverNow`. The body is memoised by
 * what it is built from (page, season row, standings and projection `computed_at`, sync state), so
 * a poll that changed nothing reads three small rows and answers 304 without building anything.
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
	const row = currentSeason(db);
	const sync = syncSummary(db, now);
	const stats = row
		? db
				.select({ total: count(), at: max(seasonStanding.computedAt) })
				.from(seasonStanding)
				.where(eq(seasonStanding.seasonId, row.id))
				.get()
		: undefined;
	const liveAt =
		row && (row.status === 'live' || row.status === 'closing')
			? (db
					.select({ at: seasonLive.computedAt })
					.from(seasonLive)
					.where(eq(seasonLive.seasonId, row.id))
					.get()?.at ?? null)
			: null;
	const key = JSON.stringify([limit, page, row ?? null, stats ?? null, liveAt, sync]);
	const body = memo(
		db,
		'live-standings',
		key,
		() => buildLiveBody(db, row, stats, liveAt, sync, limit, page),
		{ now, ttlMs: LIVE_MEMO_TTL_MS }
	);
	const headers = { ...JSON_HEADERS, 'cache-control': LIVE_CACHE_CONTROL, etag: body.etag };
	if (matches(ifNoneMatch, body.etag)) return new Response(null, { status: 304, headers });
	const age = {
		official: ageOf(body.at.official, now),
		live: ageOf(body.at.live, now),
		liveSource: ageOf(body.at.liveSource, now)
	};
	return new Response(
		`${body.json.slice(0, -1)},"serverNow":${now},"age":${JSON.stringify(age)}}`,
		{ status: 200, headers }
	);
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
				stale: sync.stale
			}
		},
		200,
		{ 'cache-control': 'no-store' }
	);
}
