import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { isLichessError, LichessError } from '../../src/lib/server/lichess/errors.ts';
import { Lane, type LaneOptions, type Priority } from '../../src/lib/server/lichess/lane.ts';

const START = Date.UTC(2026, 10, 17, 12);
const ok = () => new Response('{"ok":true}', { status: 200 });
const text = (response: Response) => response.text();

beforeEach(() => {
	vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
	vi.setSystemTime(START);
});
afterEach(() => vi.useRealTimers());

type FetchFn = (url: URL, init: RequestInit) => Promise<Response>;
const lane = (fetchFn: FetchFn, options: Partial<LaneOptions> = {}) =>
	new Lane({
		allowInsecure: true,
		userAgent: 'arena-tests (tests@example.org)',
		fetch: fetchFn as unknown as typeof fetch,
		random: () => 0.5,
		...options
	});

/** A fetch that never answers until its signal aborts. */
const hang: FetchFn = (_url, init) =>
	new Promise((_, reject) => {
		init.signal?.addEventListener('abort', () =>
			reject(new DOMException('aborted', 'AbortError'))
		);
	});

const failure = async (promise: Promise<unknown>): Promise<LichessError> => {
	try {
		await promise;
	} catch (error) {
		if (isLichessError(error)) return error;
		throw error;
	}
	throw new Error('expected a LichessError');
};

describe('request basics', () => {
	it('refuses to exist without a User-Agent', () => {
		expect(() => new Lane({ userAgent: '  ' })).toThrow(/User-Agent/);
	});

	it('sends the User-Agent and never a token unless the call asks for the organizer', async () => {
		const seen: Headers[] = [];
		const l = lane(
			async (_url, init) => {
				seen.push(new Headers(init.headers));
				return ok();
			},
			{ minGapMs: 0, organizerToken: async () => 'organizer-secret' }
		);
		await l.request('live', { path: '/api/x' }, text);
		await l.request('organizer', { path: '/api/y', auth: 'organizer' }, text);
		await l.request('live', { path: '/api/z', auth: 'optional' }, text);
		expect(seen.map((h) => h.get('user-agent'))).toEqual(
			Array(3).fill('arena-tests (tests@example.org)')
		);
		expect(seen.map((h) => h.get('authorization'))).toEqual([
			null,
			'Bearer organizer-secret',
			'Bearer organizer-secret'
		]);
	});

	it('fails an organizer call without a token before touching the network', async () => {
		const fetchFn = vi.fn(async () => ok());
		const l = lane(fetchFn as unknown as FetchFn);
		const error = await failure(
			l.request('organizer', { path: '/a', auth: 'organizer' }, text)
		);
		expect(error.kind).toBe('auth');
		expect(fetchFn).not.toHaveBeenCalled();
	});

	it('retries an optional-auth call anonymously when the token is rejected', async () => {
		const auths: (string | null)[] = [];
		const l = lane(
			async (_url, init) => {
				const auth = new Headers(init.headers).get('authorization');
				auths.push(auth);
				return auth ? new Response('no', { status: 401 }) : ok();
			},
			{ organizerToken: async () => 'stale' }
		);
		await l.request('live', { path: '/a', auth: 'optional' }, text);
		expect(auths).toEqual(['Bearer stale', null]);
	});

	it('builds the query string and rejects 4xx without retrying', async () => {
		const fetchFn = vi.fn(
			async (url: URL) => new Response(url.search, { status: url.search ? 404 : 200 })
		);
		const l = lane(fetchFn as unknown as FetchFn);
		const error = await failure(
			l.request('live', { path: '/a', query: { nb: 200, sheet: false } }, text)
		);
		expect(error).toMatchObject({ kind: 'http', status: 404 });
		expect(fetchFn).toHaveBeenCalledTimes(1);
		expect(String(fetchFn.mock.calls[0]?.[0])).toBe('https://lichess.org/a?nb=200&sheet=false');
	});
});

describe('serialisation, gap and priorities', () => {
	it('runs one request at a time with at least 250 ms between them', async () => {
		let running = 0;
		let maxRunning = 0;
		const starts: number[] = [];
		const l = lane(async () => {
			running++;
			maxRunning = Math.max(maxRunning, running);
			starts.push(Date.now());
			await new Promise((resolve) => setTimeout(resolve, 100));
			running--;
			return ok();
		});
		const all = Promise.all([1, 2, 3].map(() => l.request('live', { path: '/a' }, text)));
		await vi.advanceTimersByTimeAsync(2000);
		await all;
		expect(maxRunning).toBe(1);
		expect(starts[1]! - starts[0]!).toBeGreaterThanOrEqual(350);
		expect(starts[2]! - starts[1]!).toBeGreaterThanOrEqual(350);
	});

	it('serves organizer > finalize > live > profiles > games', async () => {
		const order: string[] = [];
		let open!: () => void;
		const gate = new Promise<void>((resolve) => (open = resolve));
		const l = lane(
			async (url) => {
				if (url.pathname === '/first') await gate;
				order.push(url.pathname.slice(1));
				return ok();
			},
			{ minGapMs: 0 }
		);
		const first = l.request('games', { path: '/first' }, text);
		await vi.advanceTimersByTimeAsync(0);
		const priorities: Priority[] = ['games', 'profiles', 'live', 'finalize', 'organizer'];
		const queued = priorities.map((p) => l.request(p, { path: `/${p}` }, text));
		expect(l.hasWaitingAbove('games')).toBe(true);
		expect(l.hasWaitingAbove('organizer')).toBe(false);
		open();
		await Promise.all([first, ...queued]);
		expect(order).toEqual(['first', 'organizer', 'finalize', 'live', 'profiles', 'games']);
	});

	it('is idle only when nothing runs or waits', async () => {
		const l = lane(async () => ok(), { minGapMs: 0 });
		expect(l.isIdle()).toBe(true);
		const pending = l.request('live', { path: '/a' }, text);
		expect(l.isIdle()).toBe(false);
		await pending;
		expect(l.isIdle()).toBe(true);
	});
});

describe('hardening and limits', () => {
	it('refuses a non-https base URL unless explicitly allowed', () => {
		expect(() => new Lane({ userAgent: 'ua', baseUrl: 'http://lichess.org' })).toThrow(/https/);
		expect(
			() => new Lane({ userAgent: 'ua', baseUrl: 'http://127.0.0.1:1', allowInsecure: true })
		).not.toThrow();
	});

	it('never follows a redirect when it sends the organizer token', async () => {
		const modes: (RequestRedirect | undefined)[] = [];
		const l = lane(
			async (_url, init) => {
				modes.push(init.redirect);
				return ok();
			},
			{ minGapMs: 0, organizerToken: async () => 'organizer-secret' }
		);
		await l.request('live', { path: '/a' }, text);
		await l.request('organizer', { path: '/b', auth: 'organizer' }, text);
		expect(modes).toEqual(['follow', 'error']);
	});

	it('removes a queued call when its signal aborts, without touching the others', async () => {
		let open!: () => void;
		const gate = new Promise<void>((resolve) => (open = resolve));
		const paths: string[] = [];
		const l = lane(
			async (url) => {
				paths.push(url.pathname);
				if (url.pathname === '/first') await gate;
				return ok();
			},
			{ minGapMs: 0 }
		);
		const first = l.request('live', { path: '/first' }, text);
		await vi.advanceTimersByTimeAsync(0);
		const controller = new AbortController();
		const dropped = failure(l.request('games', { path: '/dropped' }, text, controller.signal));
		const kept = l.request('profiles', { path: '/kept' }, text);
		controller.abort();
		expect((await dropped).kind).toBe('aborted');
		expect(l.hasWaitingAbove('games')).toBe(true);
		open();
		await Promise.all([first, kept]);
		expect(paths).toEqual(['/first', '/kept']);
	});

	it('fails a stream that outlives its maximum duration', async () => {
		const l = lane(async () => ok(), { minGapMs: 0, maxStreamMs: 5000 });
		const stuck = failure(
			l.request(
				'live',
				{ path: '/a' },
				(_response, { signal }) =>
					new Promise((_, reject) =>
						signal.addEventListener('abort', () => reject(new Error('cut')))
					)
			)
		);
		await vi.advanceTimersByTimeAsync(5000);
		expect((await stuck).kind).toBe('timeout');
	});
});

describe('429', () => {
	const rateLimited = () => new Response('slow down', { status: 429 });

	it('pauses the whole lane for 60 s, doubling on repeat up to 15 minutes', async () => {
		const answers: (() => Response)[] = [];
		const fetchFn = vi.fn(async () => answers.shift()!());
		const pauses: [number, number][] = [];
		const l = lane(fetchFn as unknown as FetchFn, {
			minGapMs: 0,
			onPause: (u, b) => pauses.push([u, b])
		});
		const expected = [60, 120, 240, 480, 900, 900];
		for (const seconds of expected) {
			answers.push(rateLimited);
			const error = await failure(l.request('live', { path: '/a' }, text));
			expect(error).toMatchObject({
				kind: 'paused',
				status: 429,
				pausedUntil: Date.now() + seconds * 1000
			});
			await vi.advanceTimersByTimeAsync(seconds * 1000);
		}
		expect(pauses.at(-1)?.[1]).toBe(900_000);
		answers.push(ok);
		await l.request('live', { path: '/a' }, text);
		answers.push(rateLimited);
		const again = await failure(l.request('live', { path: '/a' }, text));
		expect(again.pausedUntil).toBe(Date.now() + 60_000);
	});

	it('fails calls fast while paused, flushes the queue and resumes after the pause', async () => {
		let release!: () => void;
		let calls = 0;
		const fetchFn = vi.fn(async () => {
			calls++;
			if (calls === 1) {
				await new Promise<void>((resolve) => (release = resolve));
				return rateLimited();
			}
			return ok();
		});
		const l = lane(fetchFn as unknown as FetchFn, { minGapMs: 0 });
		const first = failure(l.request('live', { path: '/a' }, text));
		await vi.advanceTimersByTimeAsync(0);
		const queued = failure(l.request('profiles', { path: '/b' }, text));
		release();
		expect((await first).kind).toBe('paused');
		expect((await queued).kind).toBe('paused');
		expect(l.isPaused()).toBe(true);
		expect((await failure(l.request('organizer', { path: '/c' }, text))).kind).toBe('paused');
		expect(fetchFn).toHaveBeenCalledTimes(1);
		await vi.advanceTimersByTimeAsync(60_000);
		expect(l.isPaused()).toBe(false);
		await l.request('live', { path: '/d' }, text);
		expect(fetchFn).toHaveBeenCalledTimes(2);
	});

	it('honours a Retry-After above the 15 minute doubling cap', async () => {
		const fetchFn = vi.fn(
			async () => new Response('', { status: 429, headers: { 'retry-after': '3600' } })
		);
		const l = lane(fetchFn as unknown as FetchFn, { minGapMs: 0 });
		expect((await failure(l.request('live', { path: '/a' }, text))).pausedUntil).toBe(
			Date.now() + 3_600_000
		);
	});

	it('honours a longer Retry-After and restores a persisted pause', async () => {
		const fetchFn = vi.fn(
			async () => new Response('', { status: 429, headers: { 'retry-after': '300' } })
		);
		const l = lane(fetchFn as unknown as FetchFn, { minGapMs: 0 });
		expect((await failure(l.request('live', { path: '/a' }, text))).pausedUntil).toBe(
			Date.now() + 300_000
		);
		const restored = lane(fetchFn as unknown as FetchFn);
		restored.restorePause(Date.now() + 5000, 120_000);
		expect((await failure(restored.request('live', { path: '/a' }, text))).kind).toBe('paused');
	});
});

describe('failures', () => {
	it('retries network errors with jittered backoff and then succeeds', async () => {
		let calls = 0;
		const times: number[] = [];
		const l = lane(
			async () => {
				times.push(Date.now());
				if (++calls <= 2) throw new TypeError('fetch failed');
				return ok();
			},
			{ minGapMs: 0, retryBaseMs: 1000 }
		);
		const done = l.request('live', { path: '/a' }, text);
		await vi.advanceTimersByTimeAsync(10_000);
		await done;
		expect(times.map((t) => t - START)).toEqual([0, 1000, 3000]);
	});

	it('gives up after the retries with a network error, and retries 5xx the same way', async () => {
		const fetchFn = vi.fn(async () => {
			throw new TypeError('fetch failed');
		});
		const l = lane(fetchFn as unknown as FetchFn, { minGapMs: 0 });
		const failed = failure(l.request('live', { path: '/a' }, text));
		await vi.advanceTimersByTimeAsync(10_000);
		expect((await failed).kind).toBe('network');
		expect(fetchFn).toHaveBeenCalledTimes(3);

		const server = vi.fn(async () => new Response('x', { status: 503 }));
		const l2 = lane(server as unknown as FetchFn, { minGapMs: 0 });
		const failed2 = failure(l2.request('live', { path: '/a' }, text));
		await vi.advanceTimersByTimeAsync(10_000);
		expect(await failed2).toMatchObject({ kind: 'http', status: 503 });
		expect(server).toHaveBeenCalledTimes(3);
	});

	it('does not retry a POST by default', async () => {
		const fetchFn = vi.fn(async () => {
			throw new TypeError('fetch failed');
		});
		const l = lane(fetchFn as unknown as FetchFn, { minGapMs: 0 });
		expect((await failure(l.request('live', { path: '/a', method: 'POST' }, text))).kind).toBe(
			'network'
		);
		expect(fetchFn).toHaveBeenCalledTimes(1);
	});

	it('times a call out when the headers do not arrive', async () => {
		const l = lane(hang, { minGapMs: 0, timeoutMs: 5000 });
		const failed = failure(l.request('live', { path: '/a', retries: 0 }, text));
		await vi.advanceTimersByTimeAsync(5000);
		expect((await failed).kind).toBe('timeout');
	});

	it('aborts the call in flight and everything queued on close', async () => {
		const l = lane(hang, { minGapMs: 0 });
		const inFlight = failure(l.request('live', { path: '/a' }, text));
		await vi.advanceTimersByTimeAsync(0);
		const queued = failure(l.request('games', { path: '/b' }, text));
		l.close();
		expect((await inFlight).kind).toBe('aborted');
		expect((await queued).kind).toBe('aborted');
		expect((await failure(l.request('live', { path: '/c' }, text))).kind).toBe('aborted');
	});

	it('aborts when the caller aborts', async () => {
		const l = lane(hang, { minGapMs: 0 });
		const controller = new AbortController();
		const failed = failure(l.request('live', { path: '/a' }, text, controller.signal));
		await vi.advanceTimersByTimeAsync(0);
		controller.abort();
		expect((await failed).kind).toBe('aborted');
	});
});
