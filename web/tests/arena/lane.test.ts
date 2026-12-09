import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	ArenaAbortedError,
	ArenaApiError,
	ArenaNetworkError,
	ArenaProtocolError,
	ArenaTimeoutError
} from '../../src/lib/server/arena/errors.ts';
import { ArenaLane, retryAfterMs } from '../../src/lib/server/arena/lane.ts';
import { logger } from '../../src/lib/server/http/logger.ts';
import { apiError, CONFIG, fakeFetch, json, KEY, type Call } from './fixtures.ts';

const T0 = Date.UTC(2026, 11, 9, 12);
const TEMPLATE = '/api/v1/users/{user}/rating/{perf}';
const get = (lane: ArenaLane, extra: { signal?: AbortSignal; pauses?: { ms: number } } = {}) =>
	lane.request({
		template: TEMPLATE,
		path: '/api/v1/users/7/rating/3',
		query: { secret_looking: 'q-value' },
		...extra
	});

/** A handler answering from a list, one per call; the last one repeats. */
const sequence = (...answers: Array<(call: Call) => Response | Promise<Response>>) => {
	let i = 0;
	return (call: Call) => answers[Math.min(i++, answers.length - 1)](call);
};

/** A fetch that never answers until its signal aborts. */
const hang = (call: Call) =>
	new Promise<Response>((_, reject) =>
		call.signal?.addEventListener('abort', () => reject(call.signal?.reason), { once: true })
	);

let warn: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
	vi.useFakeTimers({ now: T0, toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] });
	warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
});
afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

/** Every log argument and every error message: none may carry the key, path values or query. */
function expectNoLeak(...texts: string[]) {
	const logged = JSON.stringify(warn.mock.calls);
	for (const text of [logged, ...texts]) {
		expect(text).not.toContain(KEY);
		expect(text).not.toContain('q-value');
		expect(text).not.toContain('/users/7/');
	}
}

describe('arena lane', () => {
	it('sends the bearer key and the query, and parses the JSON body', async () => {
		const { fetch, calls } = fakeFetch(() => json(200, { ok: 1 }));
		const lane = new ArenaLane({ config: CONFIG, fetch });
		await expect(get(lane)).resolves.toEqual({ status: 200, body: { ok: 1 } });
		expect(calls[0]).toMatchObject({
			path: '/api/v1/users/7/rating/3',
			query: { secret_looking: 'q-value' },
			authorization: `Bearer ${KEY}`
		});
	});

	it('runs one request at a time, started at most every 50 ms', async () => {
		const started: number[] = [];
		let inFlight = 0;
		let maxInFlight = 0;
		const { fetch } = fakeFetch(async () => {
			started.push(Date.now() - T0);
			maxInFlight = Math.max(maxInFlight, ++inFlight);
			await new Promise((resolve) => setTimeout(resolve, 10));
			inFlight--;
			return json(200, {});
		});
		const lane = new ArenaLane({ config: CONFIG, fetch });
		const all = Promise.all([get(lane), get(lane), get(lane)]);
		await vi.advanceTimersByTimeAsync(500);
		await all;
		expect(maxInFlight).toBe(1);
		expect(started).toEqual([0, 50, 100]);
	});

	it('pauses the whole lane for Retry-After on 429, then retries', async () => {
		const started: number[] = [];
		const { fetch } = fakeFetch(
			sequence(
				() => apiError(429, 'rate-limited', { 'retry-after': '2' }),
				() => {
					started.push(Date.now() - T0);
					return json(200, {});
				}
			)
		);
		const lane = new ArenaLane({ config: CONFIG, fetch });
		const pauses = { ms: 0 };
		const first = get(lane, { pauses });
		const second = get(lane);
		await vi.advanceTimersByTimeAsync(1999);
		expect(started).toEqual([]);
		await vi.advanceTimersByTimeAsync(200);
		await Promise.all([first, second]);
		expect(started[0]).toBe(2000);
		expect(started[1]).toBe(2050);
		expect(pauses.ms).toBe(2000);
		expect(warn).toHaveBeenCalledWith(
			{ path: TEMPLATE, pauseMs: 2000 },
			'arena rate limited: lane paused'
		);
		expectNoLeak();
	});

	it('never pauses longer than a minute, whatever Retry-After says', async () => {
		const started: number[] = [];
		const { fetch } = fakeFetch(
			sequence(
				() => apiError(429, 'rate-limited', { 'retry-after': '3600' }),
				() => {
					started.push(Date.now() - T0);
					return json(200, {});
				}
			)
		);
		const lane = new ArenaLane({ config: CONFIG, fetch });
		const result = get(lane);
		await vi.advanceTimersByTimeAsync(60_000);
		await result;
		expect(started).toEqual([60_000]);
	});

	it('pauses one second on a 429 without Retry-After and gives up after the retries', async () => {
		const { fetch, calls } = fakeFetch(() => apiError(429, 'rate-limited'));
		const lane = new ArenaLane({ config: CONFIG, fetch });
		const result = get(lane).catch((e: unknown) => e);
		await vi.advanceTimersByTimeAsync(2999);
		expect(calls).toHaveLength(3);
		await vi.advanceTimersByTimeAsync(10);
		const error = await result;
		expect(calls).toHaveLength(4);
		expect(error).toBeInstanceOf(ArenaApiError);
		expect(error).toMatchObject({ status: 429, code: 'rate-limited' });
	});

	it('retries 503 warming with jittered backoff, then succeeds', async () => {
		const times: number[] = [];
		const { fetch } = fakeFetch(
			sequence(
				() => {
					times.push(Date.now() - T0);
					return apiError(503, 'warming');
				},
				() => {
					times.push(Date.now() - T0);
					return apiError(503, 'warming');
				},
				() => {
					times.push(Date.now() - T0);
					return json(200, { done: true });
				}
			)
		);
		const random = vi.fn().mockReturnValueOnce(0).mockReturnValueOnce(0.99);
		const lane = new ArenaLane({ config: CONFIG, fetch, random });
		const result = get(lane);
		await vi.advanceTimersByTimeAsync(2000);
		await expect(result).resolves.toMatchObject({ body: { done: true } });
		// 250 ms x 0.5, then 500 ms x 1.49
		expect(times).toEqual([0, 125, 125 + 745]);
		expectNoLeak();
	});

	it('fails with the code after three retries of 503 busy, and does not retry 503 full', async () => {
		const busy = fakeFetch(() => apiError(503, 'busy'));
		const lane = new ArenaLane({ config: CONFIG, fetch: busy.fetch, random: () => 0.5 });
		const result = get(lane).catch((e: unknown) => e);
		await vi.advanceTimersByTimeAsync(5000);
		expect(await result).toMatchObject({ status: 503, code: 'busy' });
		expect(busy.calls).toHaveLength(4);

		const full = fakeFetch(() => apiError(503, 'full'));
		const other = new ArenaLane({ config: CONFIG, fetch: full.fetch });
		await expect(get(other)).rejects.toMatchObject({ status: 503, code: 'full' });
		expect(full.calls).toHaveLength(1);
	});

	it('maps unknown codes and bodies without JSON', async () => {
		const { fetch } = fakeFetch(
			sequence(
				() => apiError(400, 'something-new'),
				() => new Response('oops', { status: 500 }),
				() => new Response('not json', { status: 200 })
			)
		);
		const lane = new ArenaLane({ config: CONFIG, fetch, minIntervalMs: 0 });
		await expect(get(lane)).rejects.toMatchObject({ status: 400, code: 'unknown' });
		await expect(get(lane)).rejects.toMatchObject({ status: 500, code: 'unknown' });
		await expect(get(lane)).rejects.toBeInstanceOf(ArenaProtocolError);
	});

	it('times out after 10 s and keeps the lane usable', async () => {
		const { fetch } = fakeFetch(sequence(hang, () => json(200, { next: true })));
		const lane = new ArenaLane({ config: CONFIG, fetch });
		const first = get(lane).catch((e: unknown) => e);
		const second = get(lane);
		await vi.advanceTimersByTimeAsync(9_999);
		await vi.advanceTimersByTimeAsync(100);
		const error = (await first) as Error;
		expect(error).toBeInstanceOf(ArenaTimeoutError);
		expect(error.message).toBe(`arena ${TEMPLATE}: no answer within 10000 ms`);
		await expect(second).resolves.toMatchObject({ body: { next: true } });
	});

	it('aborts on the caller signal, in flight or while paused', async () => {
		const inFlight = fakeFetch(hang);
		const lane = new ArenaLane({ config: CONFIG, fetch: inFlight.fetch });
		const controller = new AbortController();
		const pending = get(lane, { signal: controller.signal }).catch((e: unknown) => e);
		await vi.advanceTimersByTimeAsync(1);
		controller.abort();
		expect(await pending).toBeInstanceOf(ArenaAbortedError);

		const limited = fakeFetch(() => apiError(429, 'rate-limited', { 'retry-after': '30' }));
		const paused = new ArenaLane({ config: CONFIG, fetch: limited.fetch });
		const shutdown = new AbortController();
		const waiting = get(paused, { signal: shutdown.signal }).catch((e: unknown) => e);
		await vi.advanceTimersByTimeAsync(1000);
		shutdown.abort();
		expect(await waiting).toBeInstanceOf(ArenaAbortedError);
		expect(limited.calls).toHaveLength(1);
		// a request queued after shutdown never reaches arena
		await expect(get(paused, { signal: shutdown.signal })).rejects.toBeInstanceOf(
			ArenaAbortedError
		);
		expect(limited.calls).toHaveLength(1);
	});

	it('reports a network failure by its system code only', async () => {
		const { fetch } = fakeFetch(() => {
			throw new TypeError('fetch failed http://127.0.0.1:4191/api/v1/users/7/rating/3', {
				cause: Object.assign(new Error('connect'), { code: 'ECONNREFUSED' })
			});
		});
		const lane = new ArenaLane({ config: CONFIG, fetch });
		const error = (await get(lane).catch((e: unknown) => e)) as Error;
		expect(error).toBeInstanceOf(ArenaNetworkError);
		expect(error.message).toBe(`arena ${TEMPLATE}: network error (ECONNREFUSED)`);
		expectNoLeak(error.message);
	});

	it('reads Retry-After as seconds or an HTTP date', () => {
		expect(retryAfterMs('3', T0)).toBe(3000);
		expect(retryAfterMs(new Date(T0 + 1500).toUTCString(), T0)).toBe(1000);
		expect(retryAfterMs('soon', T0)).toBeUndefined();
		expect(retryAfterMs(null, T0)).toBeUndefined();
	});
});
