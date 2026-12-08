import { logger } from '../http/logger.ts';
import { enqueueOutbox, type OutboxHandler } from '../sync/outbox.ts';
import type { Conn } from '../sync/state.ts';

export const CF_PURGE_KIND = 'cf_purge';
/** Pages and endpoints whose cached copy shows the season state or the standings. */
export const SEASON_PURGE_PATHS: readonly string[] = [
	'/',
	'/en',
	'/standings',
	'/en/standings',
	'/tournaments',
	'/api/season/status'
];
/** Pages and endpoints whose cached copy shows the sponsors. */
export const SPONSOR_PURGE_PATHS: readonly string[] = [
	'/',
	'/en',
	'/sponsors',
	'/en/sponsors',
	'/api/sponsors'
];
/** Cloudflare accepts at most 30 URLs per purge call. */
const PURGE_BATCH = 30;
const PURGE_TIMEOUT_MS = 10_000;

/** Queues a purge of the season pages; call it in the transaction of the change that needs it. */
export function enqueueSeasonPurge(conn: Conn, dedupeKey: string, now: number): boolean {
	return enqueueOutbox(
		conn,
		{ kind: CF_PURGE_KIND, payload: { paths: [...SEASON_PURGE_PATHS] }, dedupeKey },
		now
	);
}

/** Queues a purge of the sponsor pages; call it in the transaction of the sponsor change. */
export function enqueueSponsorPurge(conn: Conn, now: number): boolean {
	return enqueueOutbox(
		conn,
		{
			kind: CF_PURGE_KIND,
			payload: { paths: [...SPONSOR_PURGE_PATHS] },
			dedupeKey: `cf_purge:sponsors:${now}`
		},
		now
	);
}

export interface PurgeEnv {
	CLOUDFLARE_API_TOKEN?: string;
	CLOUDFLARE_ZONE_ID?: string;
	PUBLIC_ORIGIN?: string;
}

const pathsOf = (payload: Record<string, unknown>): string[] =>
	Array.isArray(payload.paths)
		? payload.paths.filter((p): p is string => typeof p === 'string' && p.startsWith('/'))
		: [];

/**
 * Outbox handler: purges the payload's paths by URL through the Cloudflare API. Unset configuration
 * is a logged no-op (development, tests); a failure throws without the token so the outbox retries.
 */
export function cfPurgeHandler(
	env: PurgeEnv = process.env,
	fetchImpl: typeof fetch = fetch
): OutboxHandler {
	return async (payload) => {
		const token = env.CLOUDFLARE_API_TOKEN;
		const zone = env.CLOUDFLARE_ZONE_ID;
		const origin = env.PUBLIC_ORIGIN?.replace(/\/+$/, '');
		if (!token || !zone || !origin) {
			logger.warn(
				'cf_purge skipped: CLOUDFLARE_API_TOKEN, CLOUDFLARE_ZONE_ID or PUBLIC_ORIGIN unset'
			);
			return;
		}
		const urls = pathsOf(payload).map((path) => `${origin}${path}`);
		for (let i = 0; i < urls.length; i += PURGE_BATCH) {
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
					body: JSON.stringify({ files: urls.slice(i, i + PURGE_BATCH) }),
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
			const body = (await response.json().catch(() => null)) as { success?: boolean } | null;
			if (!response.ok || body?.success === false) {
				throw new Error(`cloudflare purge failed: HTTP ${response.status}`);
			}
		}
	};
}
