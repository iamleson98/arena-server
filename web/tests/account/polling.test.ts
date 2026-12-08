import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	POLL_INTERVAL_MS,
	POLL_MAX_DELAY_MS,
	nextDelay,
	startPolling,
	type PollOutcome,
	type PollerEnv
} from '../../src/lib/features/join/polling.ts';
import { fetchParticipation } from '../../src/lib/features/account/client.ts';
import { splitDuration } from '../../src/lib/features/account/format.ts';

describe('polling backoff', () => {
	it('keeps the base interval while requests succeed and doubles on failures up to the ceiling', () => {
		expect(nextDelay(0)).toBe(POLL_INTERVAL_MS);
		expect([1, 2, 3, 4].map((n) => nextDelay(n))).toEqual([20_000, 40_000, 80_000, 120_000]);
		expect(nextDelay(50)).toBe(POLL_MAX_DELAY_MS);
		expect(nextDelay(0, { retryAfterMs: 60_000 })).toBe(60_000);
		expect(nextDelay(0, { retryAfterMs: 9_999_999 })).toBe(POLL_MAX_DELAY_MS);
	});
});

describe('poller', () => {
	let visible = true;
	let listener: () => void = () => undefined;
	const env: PollerEnv = {
		visible: () => visible,
		onVisibilityChange: (fn) => {
			listener = fn;
			return () => (listener = () => undefined);
		},
		setTimer: (run, ms) => setTimeout(run, ms),
		clearTimer: (h) => clearTimeout(h as ReturnType<typeof setTimeout>)
	};
	beforeEach(() => {
		vi.useFakeTimers();
		visible = true;
	});
	afterEach(() => vi.useRealTimers());

	it('polls every ten seconds, backs off after a failure and recovers', async () => {
		const results: PollOutcome[] = [
			{ ok: true },
			{ ok: false },
			{ ok: false },
			{ ok: true },
			{ ok: true }
		];
		const tick = vi.fn(async () => results.shift() ?? { ok: true });
		const stop = startPolling(tick, env);
		await vi.advanceTimersByTimeAsync(10_000);
		expect(tick).toHaveBeenCalledTimes(1);
		await vi.advanceTimersByTimeAsync(10_000); // after success: 10 s
		expect(tick).toHaveBeenCalledTimes(2);
		await vi.advanceTimersByTimeAsync(19_999); // after 1 failure: 20 s
		expect(tick).toHaveBeenCalledTimes(2);
		await vi.advanceTimersByTimeAsync(1);
		expect(tick).toHaveBeenCalledTimes(3);
		await vi.advanceTimersByTimeAsync(39_999); // after 2 failures: 40 s
		expect(tick).toHaveBeenCalledTimes(3);
		await vi.advanceTimersByTimeAsync(1);
		expect(tick).toHaveBeenCalledTimes(4);
		await vi.advanceTimersByTimeAsync(10_000); // success resets the interval
		expect(tick).toHaveBeenCalledTimes(5);
		stop();
	});

	it('treats a thrown tick as a failure and honours Retry-After', async () => {
		const tick = vi
			.fn<() => Promise<PollOutcome>>()
			.mockRejectedValueOnce(new Error('boom'))
			.mockResolvedValueOnce({ ok: false, retryAfterMs: 90_000 })
			.mockResolvedValue({ ok: true });
		const stop = startPolling(tick, env);
		await vi.advanceTimersByTimeAsync(10_000);
		await vi.advanceTimersByTimeAsync(20_000);
		expect(tick).toHaveBeenCalledTimes(2);
		await vi.advanceTimersByTimeAsync(89_999);
		expect(tick).toHaveBeenCalledTimes(2);
		await vi.advanceTimersByTimeAsync(1);
		expect(tick).toHaveBeenCalledTimes(3);
		stop();
	});

	it('pauses while the tab is hidden and polls at once when it returns', async () => {
		const tick = vi.fn(async (): Promise<PollOutcome> => ({ ok: true }));
		const stop = startPolling(tick, env);
		await vi.advanceTimersByTimeAsync(5_000);
		visible = false;
		listener();
		await vi.advanceTimersByTimeAsync(120_000);
		expect(tick).not.toHaveBeenCalled();
		visible = true;
		listener();
		await vi.advanceTimersByTimeAsync(0);
		expect(tick).toHaveBeenCalledTimes(1);
		stop();
		await vi.advanceTimersByTimeAsync(60_000);
		expect(tick).toHaveBeenCalledTimes(1);
	});

	it('stops by itself when the tick says it is done and never overlaps requests', async () => {
		let release: () => void = () => undefined;
		const slow = vi.fn(
			() =>
				new Promise<PollOutcome>((resolve) => {
					release = () => resolve({ ok: true, done: true });
				})
		);
		startPolling(slow, env);
		await vi.advanceTimersByTimeAsync(10_000);
		listener();
		await vi.advanceTimersByTimeAsync(10);
		expect(slow).toHaveBeenCalledTimes(1);
		release();
		await vi.advanceTimersByTimeAsync(60_000);
		expect(slow).toHaveBeenCalledTimes(1);
	});
});

describe('fetchParticipation', () => {
	const respond = (status: number, body: unknown = {}, headers: Record<string, string> = {}) =>
		(async () => Response.json(body, { status, headers })) as typeof fetch;

	it('maps 401 to signed out, 429 to a retry hint and failures to an error', async () => {
		expect(await fetchParticipation(respond(401, { authenticated: false }))).toEqual({
			kind: 'unauthenticated'
		});
		expect(await fetchParticipation(respond(429, {}, { 'retry-after': '30' }))).toEqual({
			kind: 'error',
			retryAfterMs: 30_000
		});
		expect(await fetchParticipation(respond(500))).toEqual({ kind: 'error' });
		expect(
			await fetchParticipation((async () => Promise.reject(new Error('x'))) as typeof fetch)
		).toEqual({
			kind: 'error'
		});
		const ok = await fetchParticipation(respond(200, { authenticated: true }));
		expect(ok.kind).toBe('ok');
	});
});

describe('splitDuration', () => {
	it('splits a remaining time and never goes negative', () => {
		expect(splitDuration(((2 * 24 + 3) * 3600 + 4 * 60 + 5) * 1000)).toEqual({
			days: 2,
			hours: 3,
			minutes: 4,
			seconds: 5
		});
		expect(splitDuration(-5000)).toEqual({ days: 0, hours: 0, minutes: 0, seconds: 0 });
	});
});
