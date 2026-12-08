import { inArray, sql } from 'drizzle-orm';
import type { Db } from '../db/connection.ts';
import { syncState, user } from '../db/schema.ts';
import { playerTag, SEASON_TAG, SPONSORS_TAG, STANDINGS_TAG } from '../http/cache-tags.ts';
import { logger } from '../http/logger.ts';
import { enqueueOutbox, type OutboxHandler } from '../sync/outbox.ts';
import type { Conn } from '../sync/state.ts';

export const CF_PURGE_KIND = 'cf_purge';
/** What a season change makes stale: every public page (season chip) and the standings. */
export const SEASON_PURGE_TAGS: readonly string[] = [SEASON_TAG, STANDINGS_TAG];
/** Cloudflare accepts at most 30 tags per purge call. */
const PURGE_BATCH = 30;
const PURGE_TIMEOUT_MS = 10_000;

/** The cache tags of some players' profiles, by user id; unknown ids are skipped. */
export function playerTags(conn: Conn, userIds: readonly number[]): string[] {
	if (userIds.length === 0) return [];
	return conn
		.select({ key: user.nameKey })
		.from(user)
		.where(inArray(user.id, [...new Set(userIds)]))
		.all()
		.map((row) => playerTag(row.key));
}

/** Queues a purge of cache tags; call it in the transaction of the change that needs it. */
export function enqueuePurge(
	conn: Conn,
	tags: readonly string[],
	dedupeKey: string,
	now: number
): boolean {
	return enqueueOutbox(
		conn,
		{ kind: CF_PURGE_KIND, payload: { tags: [...new Set(tags)] }, dedupeKey },
		now
	);
}

/** Queues a purge of the season pages and the standings; call it in the transaction of the change. */
export function enqueueSeasonPurge(conn: Conn, dedupeKey: string, now: number): boolean {
	return enqueuePurge(conn, SEASON_PURGE_TAGS, dedupeKey, now);
}

/**
 * Queues the purge of a change that moves players' standing (disqualify, reinstate, revoke, award,
 * finalise): the season pages, the standings and these players' profiles.
 */
export function enqueuePlayerPurge(
	conn: Conn,
	userIds: readonly number[],
	dedupeKey: string,
	now: number
): boolean {
	return enqueuePurge(conn, [...SEASON_PURGE_TAGS, ...playerTags(conn, userIds)], dedupeKey, now);
}

/** Queues a purge of the sponsor pages; call it in the transaction of the sponsor change. */
export function enqueueSponsorPurge(conn: Conn, now: number): boolean {
	return enqueuePurge(conn, [SPONSORS_TAG], `cf_purge:sponsors:${now}`, now);
}

export interface PurgeEnv {
	CLOUDFLARE_API_TOKEN?: string;
	CLOUDFLARE_ZONE_ID?: string;
}

export interface PurgeOptions {
	/** Called each time a purge fell back to purging the whole zone (to count it). */
	onPurgeEverything?: () => void;
}

/** `sync_state` key counting the purges that fell back to the whole zone (read by the health view). */
export const PURGE_EVERYTHING_KEY = 'cf_purge_everything';

/** Adds one to the purge-everything counter in a single upsert. */
export function countPurgeEverything(db: Db, now: number): void {
	db.insert(syncState)
		.values({ key: PURGE_EVERYTHING_KEY, value: '1', updatedAt: now })
		.onConflictDoUpdate({
			target: syncState.key,
			set: { value: sql`CAST(${syncState.value} AS INTEGER) + 1`, updatedAt: now }
		})
		.run();
}

const tagsOf = (payload: Record<string, unknown>): string[] =>
	Array.isArray(payload.tags)
		? payload.tags.filter(
				(t): t is string => typeof t === 'string' && t.length > 0 && t.length <= 1024
			)
		: [];

type Outcome = { ok: true } | { ok: false; status: number; refused: boolean };

/**
 * Outbox handler: purges the payload's cache tags through the Cloudflare API. When the zone refuses
 * a purge by tag (a 4xx other than 429), or a payload carries no tag, it purges everything instead
 * and reports it through `onPurgeEverything`. Unset configuration is a logged no-op (development,
 * tests); a failure throws without the token so the outbox retries.
 */
export function cfPurgeHandler(
	env: PurgeEnv = process.env,
	fetchImpl: typeof fetch = fetch,
	options: PurgeOptions = {}
): OutboxHandler {
	return async (payload) => {
		const token = env.CLOUDFLARE_API_TOKEN;
		const zone = env.CLOUDFLARE_ZONE_ID;
		if (!token || !zone) {
			logger.warn('cf_purge skipped: CLOUDFLARE_API_TOKEN or CLOUDFLARE_ZONE_ID unset');
			return;
		}
		const call = async (body: Record<string, unknown>): Promise<Outcome> => {
			const controller = new AbortController();
			const timer = setTimeout(() => controller.abort(), PURGE_TIMEOUT_MS);
			// A failure never carries the underlying error: it could quote the request.
			const response = await fetchImpl(
				`https://api.cloudflare.com/client/v4/zones/${encodeURIComponent(zone)}/purge_cache`,
				{
					method: 'POST',
					headers: {
						authorization: `Bearer ${token}`,
						'content-type': 'application/json'
					},
					body: JSON.stringify(body),
					signal: controller.signal
				}
			).catch(() => null);
			clearTimeout(timer);
			if (!response) {
				throw new Error(
					controller.signal.aborted
						? 'cloudflare purge timed out'
						: 'cloudflare purge failed: network error'
				);
			}
			const result = (await response.json().catch(() => null)) as {
				success?: boolean;
			} | null;
			if (response.ok && result?.success !== false) return { ok: true };
			const { status } = response;
			return { ok: false, status, refused: status >= 400 && status < 500 && status !== 429 };
		};
		const purgeEverything = async () => {
			const outcome = await call({ purge_everything: true });
			if (!outcome.ok) throw new Error(`cloudflare purge failed: HTTP ${outcome.status}`);
			options.onPurgeEverything?.();
			logger.warn('cf_purge fell back to purging everything');
		};

		const tags = tagsOf(payload);
		if (tags.length === 0) return purgeEverything();
		for (let i = 0; i < tags.length; i += PURGE_BATCH) {
			const outcome = await call({ tags: tags.slice(i, i + PURGE_BATCH) });
			if (outcome.ok) continue;
			if (outcome.refused) return purgeEverything();
			throw new Error(`cloudflare purge failed: HTTP ${outcome.status}`);
		}
	};
}
