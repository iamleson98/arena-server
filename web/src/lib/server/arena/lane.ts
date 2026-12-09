import { z } from 'zod';
import { logger } from '../http/logger.ts';
import type { ArenaApiConfig } from './config.ts';
import {
	ArenaAbortedError,
	ArenaApiError,
	ArenaNetworkError,
	ArenaProtocolError,
	ArenaTimeoutError,
	arenaErrorCode
} from './errors.ts';

// The single request lane to arena's `/api/v1` (skill `arena-sync`, item 2): one request at a
// time, started at most every `minIntervalMs` (about 20 per second against arena's 50), each
// with its own timeout and the caller's abort signal. `429` pauses the whole lane for
// `Retry-After`; `503 busy` and `503 warming` are retried with jittered backoff. Logs and errors
// name the path template only: never the filled-in path, the query or the key.

export const LANE_MIN_INTERVAL_MS = 50;
export const LANE_TIMEOUT_MS = 10_000;
/** Retries of a `429` or a `503 busy`/`warming` before the call fails. */
export const LANE_RETRIES = 3;
/** First backoff of a `503`; doubled per retry, times a jitter in `[0.5, 1.5)`. */
export const LANE_BUSY_BACKOFF_MS = 250;
/** The pause after a `429` without a usable `Retry-After`. */
export const LANE_DEFAULT_PAUSE_MS = 1000;
/** A `Retry-After` beyond this is clamped: the lane never sleeps longer. */
const MAX_PAUSE_MS = 60_000;

export interface LaneOptions {
	config: ArenaApiConfig;
	fetch?: typeof fetch;
	/** Monotonic milliseconds for request spacing and pauses (`performance.now`). */
	monotonic?: () => number;
	/** Wall-clock milliseconds, only to read a `Retry-After` given as an HTTP date. */
	now?: () => number;
	/** `[0, 1)`, for the backoff jitter. */
	random?: () => number;
	minIntervalMs?: number;
	timeoutMs?: number;
	retries?: number;
}

export interface LaneRequest {
	/** The path template, for logs and errors: `/api/v1/users/{user}/rating/{perf}`. */
	template: string;
	/** The filled-in path, starting with `/api/v1/`; its segments are already validated. */
	path: string;
	query?: Record<string, string>;
	signal?: AbortSignal;
	/** Time this call spent paused by a `429` is added here (`sync_run.paused_ms`). */
	pauses?: { ms: number };
}

export interface LaneResponse {
	status: number;
	body: unknown;
}

const errorBody = z.object({ code: z.unknown() });

/** Seconds (`Retry-After: 2`) or an HTTP date, as milliseconds from `now`. */
export function retryAfterMs(header: string | null, now: number): number | undefined {
	if (header === null) return undefined;
	const value = header.trim();
	if (/^\d+$/.test(value)) return Number(value) * 1000;
	const at = Date.parse(value);
	return Number.isNaN(at) ? undefined : Math.max(0, at - now);
}

/** Resolves after `ms`; rejects at once when `signal` aborts. */
function sleep(ms: number, signal: AbortSignal | undefined, template: string): Promise<void> {
	return new Promise((resolve, reject) => {
		if (signal?.aborted) return reject(new ArenaAbortedError(template));
		const timer = setTimeout(() => {
			signal?.removeEventListener('abort', onAbort);
			resolve();
		}, ms);
		const onAbort = () => {
			clearTimeout(timer);
			reject(new ArenaAbortedError(template));
		};
		signal?.addEventListener('abort', onAbort, { once: true });
	});
}

const parseJson = (text: string): unknown => {
	try {
		return JSON.parse(text) as unknown;
	} catch {
		return undefined;
	}
};

const systemCode = (error: unknown): string => {
	const cause =
		error instanceof Error ? (error.cause as { code?: unknown } | undefined) : undefined;
	return typeof cause?.code === 'string' && /^[A-Z0-9_]{1,40}$/.test(cause.code)
		? cause.code
		: 'fetch failed';
};

export class ArenaLane {
	readonly #config: ArenaApiConfig;
	readonly #fetch: typeof fetch;
	readonly #monotonic: () => number;
	readonly #now: () => number;
	readonly #random: () => number;
	readonly #minIntervalMs: number;
	readonly #timeoutMs: number;
	readonly #retries: number;
	/** The last request in line: the next one starts after it settles. */
	#tail: Promise<unknown> = Promise.resolve();
	/** Earliest start of the next request (monotonic ms): request spacing and `429` pauses. */
	#nextStartAt = 0;

	constructor(options: LaneOptions) {
		this.#config = options.config;
		this.#fetch = options.fetch ?? fetch;
		this.#monotonic = options.monotonic ?? (() => performance.now());
		this.#now = options.now ?? (() => Date.now());
		this.#random = options.random ?? (() => Math.random());
		this.#minIntervalMs = options.minIntervalMs ?? LANE_MIN_INTERVAL_MS;
		this.#timeoutMs = options.timeoutMs ?? LANE_TIMEOUT_MS;
		this.#retries = options.retries ?? LANE_RETRIES;
	}

	/** Queues a GET; resolves with a 2xx body, rejects with an `ArenaError`. */
	request(request: LaneRequest): Promise<LaneResponse> {
		const run = this.#tail.then(() => this.#run(request));
		this.#tail = run.catch(() => undefined);
		return run;
	}

	async #run(request: LaneRequest): Promise<LaneResponse> {
		const { template, signal } = request;
		for (let attempt = 0; ; attempt++) {
			// capped: the start time comes from this process's monotonic clock, never a deadline
			// that a bug or a huge Retry-After could push out of reach
			const wait = Math.min(this.#nextStartAt - this.#monotonic(), MAX_PAUSE_MS);
			if (wait > 0) await sleep(wait, signal, template);
			if (signal?.aborted) throw new ArenaAbortedError(template);
			this.#nextStartAt = this.#monotonic() + this.#minIntervalMs;
			const { response, text } = await this.#exchange(request);
			const status = response.status;
			const body = parseJson(text);
			if (response.ok) {
				if (body === undefined)
					throw new ArenaProtocolError(template, 'answer is not JSON');
				return { status, body };
			}
			const parsed = errorBody.safeParse(body);
			const code = arenaErrorCode(parsed.success ? parsed.data.code : undefined);
			const retryable =
				status === 429 || (status === 503 && (code === 'busy' || code === 'warming'));
			if (!retryable || attempt >= this.#retries) {
				throw new ArenaApiError(template, status, code);
			}
			if (status === 429) {
				const pause = Math.min(
					retryAfterMs(response.headers.get('retry-after'), this.#now()) ??
						LANE_DEFAULT_PAUSE_MS,
					MAX_PAUSE_MS
				);
				this.#nextStartAt = Math.max(this.#nextStartAt, this.#monotonic() + pause);
				if (request.pauses) request.pauses.ms += pause;
				logger.warn({ path: template, pauseMs: pause }, 'arena rate limited: lane paused');
			} else {
				const backoff = Math.round(
					LANE_BUSY_BACKOFF_MS * 2 ** attempt * (0.5 + this.#random())
				);
				logger.warn(
					{ path: template, code, attempt: attempt + 1, backoffMs: backoff },
					'arena busy: retrying'
				);
				await sleep(backoff, signal, template);
			}
		}
	}

	/** One HTTP exchange, body included, under the per-call timeout and the caller's signal. */
	async #exchange(request: LaneRequest): Promise<{ response: Response; text: string }> {
		const { template, signal } = request;
		const timeout = new AbortController();
		const timer = setTimeout(() => timeout.abort(), this.#timeoutMs);
		const combined = signal ? AbortSignal.any([signal, timeout.signal]) : timeout.signal;
		const query = request.query ? `?${new URLSearchParams(request.query)}` : '';
		try {
			const response = await this.#fetch(`${this.#config.baseUrl}${request.path}${query}`, {
				method: 'GET',
				headers: {
					authorization: `Bearer ${this.#config.key}`,
					accept: 'application/json'
				},
				redirect: 'error',
				signal: combined
			});
			return { response, text: await response.text() };
		} catch (error) {
			if (signal?.aborted) throw new ArenaAbortedError(template);
			if (timeout.signal.aborted) throw new ArenaTimeoutError(template, this.#timeoutMs);
			throw new ArenaNetworkError(template, systemCode(error));
		} finally {
			clearTimeout(timer);
		}
	}
}
