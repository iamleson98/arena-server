import { afterEach, describe, expect, it, vi } from 'vitest';
import { cfPurgeHandler, SEASON_PURGE_PATHS } from '../../src/lib/server/standings/purge.ts';

const env = {
	CLOUDFLARE_API_TOKEN: 'secret-token',
	CLOUDFLARE_ZONE_ID: 'zone-1',
	PUBLIC_ORIGIN: 'https://chess.example.org/'
};
const payload = { paths: [...SEASON_PURGE_PATHS] };

afterEach(() => vi.useRealTimers());

const ok = () =>
	vi.fn<typeof fetch>(() => Promise.resolve(Response.json({ success: true }, { status: 200 })));

describe('cf_purge handler', () => {
	it('purges the absolute URLs through the zone endpoint with the bearer token', async () => {
		const fake = ok();
		await cfPurgeHandler(env, fake)(payload);
		expect(fake).toHaveBeenCalledTimes(1);
		const [url, init] = fake.mock.calls[0]!;
		expect(url).toBe('https://api.cloudflare.com/client/v4/zones/zone-1/purge_cache');
		expect(init?.method).toBe('POST');
		expect((init?.headers as Record<string, string>).authorization).toBe('Bearer secret-token');
		expect(JSON.parse(init?.body as string)).toEqual({
			files: [
				'https://chess.example.org/',
				'https://chess.example.org/en',
				'https://chess.example.org/standings',
				'https://chess.example.org/en/standings',
				'https://chess.example.org/tournaments',
				'https://chess.example.org/api/season/status'
			]
		});
	});

	it('splits more than 30 URLs into batches', async () => {
		const fake = ok();
		const many = { paths: Array.from({ length: 35 }, (_, i) => `/p${i}`) };
		await cfPurgeHandler(env, fake)(many);
		expect(fake).toHaveBeenCalledTimes(2);
		expect(JSON.parse(fake.mock.calls[1]![1]?.body as string).files).toHaveLength(5);
	});

	it('is a no-op when the configuration is unset', async () => {
		const fake = ok();
		await cfPurgeHandler({}, fake)(payload);
		await cfPurgeHandler({ ...env, CLOUDFLARE_ZONE_ID: '' }, fake)(payload);
		expect(fake).not.toHaveBeenCalled();
	});

	it('fails without leaking the token so the outbox retries', async () => {
		const failing = vi.fn<typeof fetch>(() =>
			Promise.resolve(
				Response.json({ success: false, errors: ['secret-token'] }, { status: 403 })
			)
		);
		const error = await cfPurgeHandler(env, failing)(payload).catch((e: Error) => e);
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
