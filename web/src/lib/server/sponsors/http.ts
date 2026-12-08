import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { z } from 'zod';
import type { Db } from '../db/connection.ts';
import { MEDIA_FILE, MEDIA_TYPES, mediaPath } from './media.ts';
import { listPublic, publicSponsorIds, redirectTarget } from './service.ts';
import { MAX_BEACON_IDS, type SponsorStats } from './stats.ts';

export const PUBLIC_SPONSORS_CACHE = 'public, s-maxage=60, stale-while-revalidate=120';
export const MEDIA_CACHE = 'public, max-age=31536000, immutable';
export const MEDIA_CSP = "default-src 'none'";
const MAX_BEACON_BYTES = 2048;
const SPONSOR_ID = /^[0-9A-HJKMNP-TV-Z]{26}$/;

const notFound = (): Response =>
	new Response('Not found', {
		status: 404,
		headers: { 'content-type': 'text/plain; charset=utf-8' }
	});

/** `GET /api/sponsors`: the sponsors shown now, public and shared-cacheable (no personal data). */
export const publicSponsorsResponse = (db: Db, now: number): Response =>
	Response.json(listPublic(db, now), { headers: { 'Cache-Control': PUBLIC_SPONSORS_CACHE } });

const isPrefetch = (headers: Headers): boolean =>
	['sec-purpose', 'purpose'].some((name) => /prefetch|prerender/i.test(headers.get(name) ?? ''));

/**
 * Is this request a person following the link? Only a top-level navigation counts: the browser's
 * `Sec-Fetch-Mode: navigate` and `Sec-Fetch-Dest: document`, from our own pages
 * (`Sec-Fetch-Site: same-origin`) or typed or bookmarked (`none`). An image tag, a `fetch`, a
 * `<link rel=prefetch>` from another site or a client that sends no such headers (a script, a
 * crawler) still gets the redirect but never moves a counter.
 */
export const isHumanNavigation = (headers: Headers): boolean =>
	headers.get('sec-fetch-mode') === 'navigate' &&
	headers.get('sec-fetch-dest') === 'document' &&
	['same-origin', 'none'].includes(headers.get('sec-fetch-site') ?? '');

/**
 * `GET /r/{id}`: 302 to the stored link of a sponsor that is shown now (never a parameter), 404
 * otherwise. A click counts once per (sponsor, visitor, day), and only for a navigation by a
 * person (`isHumanNavigation`): never for a prefetch, a HEAD or a request that is not a page visit.
 * `address` is the raw client address; only a salted daily hash of it is kept, in memory.
 */
export function clickResponse(
	db: Db,
	stats: SponsorStats,
	input: { id: string; request: Request; address: string | null; now: number }
): Response {
	const { id, request, address, now } = input;
	const target = SPONSOR_ID.test(id) ? redirectTarget(db, id, now) : null;
	if (!target) return notFound();
	if (
		request.method !== 'HEAD' &&
		!isPrefetch(request.headers) &&
		isHumanNavigation(request.headers)
	) {
		const visitor = stats.visitor(address, now);
		if (visitor) stats.click(target.id, visitor, now);
	}
	return new Response(null, {
		status: 302,
		headers: {
			Location: target.url,
			'Cache-Control': 'no-store',
			'Referrer-Policy': 'no-referrer'
		}
	});
}

const beaconSchema = z.object({ ids: z.array(z.string().max(40)).max(MAX_BEACON_IDS) });

/**
 * `POST /api/i` (sendBeacon): counts one impression per visitor per sponsor per day for the ids
 * that are shown now. Whatever the body, the answer is an empty 204: a beacon has nobody to tell.
 */
export async function beaconResponse(
	db: Db,
	stats: SponsorStats,
	input: { request: Request; address: string | null; now: number }
): Promise<Response> {
	const { request, address, now } = input;
	const done = new Response(null, { status: 204, headers: { 'Cache-Control': 'no-store' } });
	const length = Number(request.headers.get('content-length') ?? 0);
	if (!(length <= MAX_BEACON_BYTES)) return done;
	let text: string;
	try {
		text = await request.text();
	} catch {
		return done;
	}
	if (text.length > MAX_BEACON_BYTES) return done;
	let parsed: z.ZodSafeParseResult<z.infer<typeof beaconSchema>>;
	try {
		parsed = beaconSchema.safeParse(JSON.parse(text));
	} catch {
		return done;
	}
	if (!parsed.success) return done;
	const visitor = stats.visitor(address, now);
	if (!visitor) return done;
	const shown = publicSponsorIds(db, now);
	stats.impressions(
		parsed.data.ids.filter((id) => shown.has(id)),
		visitor,
		now
	);
	return done;
}

/**
 * `GET /media/sponsors/{hash}.{png|webp}`: streams a stored logo with the type fixed by its
 * extension, `nosniff`, a deny-all CSP and a one-year immutable cache (the name is the content hash).
 */
export async function mediaResponse(dir: string, file: string): Promise<Response> {
	const match = MEDIA_FILE.exec(file);
	if (!match) return notFound();
	const [, hash, ext] = match;
	const path = mediaPath(dir, hash, ext);
	let size: number;
	try {
		const info = await stat(path);
		if (!info.isFile()) return notFound();
		size = info.size;
	} catch {
		return notFound();
	}
	return new Response(Readable.toWeb(createReadStream(path)) as ReadableStream, {
		headers: {
			'Content-Type': MEDIA_TYPES[ext as keyof typeof MEDIA_TYPES],
			'Content-Length': String(size),
			'X-Content-Type-Options': 'nosniff',
			'Cache-Control': MEDIA_CACHE,
			'Content-Security-Policy': MEDIA_CSP
		}
	});
}
