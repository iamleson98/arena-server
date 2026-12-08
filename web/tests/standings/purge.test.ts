import { afterEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { outbox, syncState } from '../../src/lib/server/db/schema.ts';
import { playerTag } from '../../src/lib/server/http/cache-tags.ts';
import { nameKey } from '../../src/lib/server/auth/names.ts';
import {
	cfPurgeHandler,
	countPurgeEverything,
	enqueuePlayerPurge,
	enqueueSeasonPurge,
	PURGE_EVERYTHING_KEY,
	SEASON_PURGE_TAGS
} from '../../src/lib/server/standings/purge.ts';
import { insertUser, nameOf, T0, tempDb } from './world.ts';

const env = { CLOUDFLARE_API_TOKEN: 'secret-token', CLOUDFLARE_ZONE_ID: 'zone-1' };
const payload = { tags: [...SEASON_PURGE_TAGS] };

afterEach(() => vi.useRealTimers());

const reply = (status: number, success = status < 400) =>
	Promise.resolve(Response.json({ success, errors: ['secret-token'] }, { status }));
const ok = () => vi.fn<typeof fetch>(() => reply(200));
const bodyOf = (fake: ReturnType<typeof ok>, call: number) =>
	JSON.parse(fake.mock.calls[call]![1]?.body as string) as Record<string, unknown>;

describe('cf_purge handler', () => {
	it('purges the tags through the zone endpoint with the bearer token', async () => {
		const fake = ok();
		await cfPurgeHandler(env, fake)(payload);
		expect(fake).toHaveBeenCalledTimes(1);
		const [url, init] = fake.mock.calls[0]!;
		expect(url).toBe('https://api.cloudflare.com/client/v4/zones/zone-1/purge_cache');
		expect(init?.method).toBe('POST');
		expect((init?.headers as Record<string, string>).authorization).toBe('Bearer secret-token');
		expect(bodyOf(fake, 0)).toEqual({ tags: ['season', 'standings'] });
	});

	it('splits more than 30 tags into batches', async () => {
		const fake = ok();
		const many = { tags: Array.from({ length: 35 }, (_, i) => `player:p${i}`) };
		await cfPurgeHandler(env, fake)(many);
		expect(fake).toHaveBeenCalledTimes(2);
		expect(bodyOf(fake, 1).tags).toHaveLength(5);
	});

	it('is a no-op when the configuration is unset', async () => {
		const fake = ok();
		await cfPurgeHandler({}, fake)(payload);
		await cfPurgeHandler({ ...env, CLOUDFLARE_ZONE_ID: '' }, fake)(payload);
		expect(fake).not.toHaveBeenCalled();
	});

	it('falls back to purging everything when the zone refuses a purge by tag, and counts it', async () => {
		const fake = vi.fn<typeof fetch>((_url, init) =>
			JSON.parse(init?.body as string).tags ? reply(400) : reply(200)
		);
		const counted = vi.fn();
		await cfPurgeHandler(env, fake, { onPurgeEverything: counted })(payload);
		expect(fake).toHaveBeenCalledTimes(2);
		expect(bodyOf(fake, 1)).toEqual({ purge_everything: true });
		expect(counted).toHaveBeenCalledTimes(1);
	});

	it('purges everything for a payload without tags', async () => {
		const fake = ok();
		const counted = vi.fn();
		await cfPurgeHandler(env, fake, { onPurgeEverything: counted })({ paths: ['/'] });
		expect(bodyOf(fake, 0)).toEqual({ purge_everything: true });
		expect(counted).toHaveBeenCalledTimes(1);
	});

	it('retries (throws) on a rate limit or a server error instead of purging everything', async () => {
		for (const status of [429, 503]) {
			const fake = vi.fn<typeof fetch>(() => reply(status));
			const counted = vi.fn();
			const error = await cfPurgeHandler(env, fake, { onPurgeEverything: counted })(
				payload
			).catch((e: Error) => e);
			expect((error as Error).message).toBe(`cloudflare purge failed: HTTP ${status}`);
			expect(fake).toHaveBeenCalledTimes(1);
			expect(counted).not.toHaveBeenCalled();
		}
	});

	it('fails without leaking the token so the outbox retries', async () => {
		const refused = vi.fn<typeof fetch>(() => reply(403));
		const error = await cfPurgeHandler(env, refused)(payload).catch((e: Error) => e);
		expect(error).toBeInstanceOf(Error);
		expect((error as Error).message).toBe('cloudflare purge failed: HTTP 403');
		const down = vi.fn<typeof fetch>(() =>
			Promise.reject(new Error('connect to secret-token'))
		);
		const network = await cfPurgeHandler(env, down)(payload).catch((e: Error) => e);
		expect((network as Error).message).not.toContain('secret-token');
	});

	it('gives up on a hung request after the timeout', async () => {
		vi.useFakeTimers();
		const hung = vi.fn<typeof fetch>(
			(_url, init) =>
				new Promise((_resolve, reject) => {
					init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
				})
		);
		const result = cfPurgeHandler(env, hung)(payload).catch((e: Error) => e);
		await vi.advanceTimersByTimeAsync(10_001);
		expect(((await result) as Error).message).toBe('cloudflare purge timed out');
	});
});

describe('enqueueing purges', () => {
	it('queues the season tags plus the players’ profile tags, once per dedupe key', () => {
		const t = tempDb();
		try {
			insertUser(t.db, 1);
			insertUser(t.db, 2);
			expect(enqueuePlayerPurge(t.db, [1, 2, 2, 99], 'cf_purge:dq:s:1', T0)).toBe(true);
			expect(enqueuePlayerPurge(t.db, [1], 'cf_purge:dq:s:1', T0 + 1)).toBe(false);
			expect(enqueueSeasonPurge(t.db, 'cf_purge:season:s:live', T0)).toBe(true);
			const rows = t.db.select().from(outbox).all();
			expect(rows).toHaveLength(2);
			const dq = rows.find((r) => r.dedupeKey === 'cf_purge:dq:s:1')!;
			expect((dq.payload as { tags: string[] }).tags.sort()).toEqual(
				[
					'season',
					'standings',
					playerTag(nameKey(nameOf(1))),
					playerTag(nameKey(nameOf(2)))
				].sort()
			);
		} finally {
			t.close();
		}
	});

	it('counts the purge-everything fallbacks', () => {
		const t = tempDb();
		try {
			countPurgeEverything(t.db, T0);
			countPurgeEverything(t.db, T0 + 1);
			const row = t.db
				.select()
				.from(syncState)
				.where(eq(syncState.key, PURGE_EVERYTHING_KEY))
				.get();
			expect(row?.value).toBe('2');
		} finally {
			t.close();
		}
	});
});
