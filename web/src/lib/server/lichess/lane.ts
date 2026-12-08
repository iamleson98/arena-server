import { LichessError } from './errors.ts';

/** Highest priority first (docs/ARCHITECTURE.md §4). */
export const PRIORITIES = ['organizer', 'finalize', 'live', 'profiles', 'games'] as const;
export type Priority = (typeof PRIORITIES)[number];

export interface LaneRequest {
	method?: 'GET' | 'POST';
	path: string;
	query?: Record<string, string | number | boolean>;
	body?: string | URLSearchParams;
	headers?: Record<string, string>;
	/** `organizer`: the organizer token is mandatory; `optional`: used when present. */
	auth?: 'organizer' | 'optional';
	/** Time to receive the response headers (default: the lane's `timeoutMs`). */
	timeoutMs?: number;
	/** Network and 5xx retries (default 2 for GET, 0 for POST). */
	retries?: number;
	/** Overrides the lane's maximum stream duration for this call. */
	maxStreamMs?: number;
}

export interface LaneContext {
	/** Aborts on lane shutdown or when the caller's signal aborts. */
	signal: AbortSignal;
}

export interface LaneOptions {
	userAgent: string;
	baseUrl?: string;
	fetch?: typeof fetch;
	now?: () => number;
	random?: () => number;
	minGapMs?: number;
	timeoutMs?: number;
	retryBaseMs?: number;
	/** Longest a streamed body may take before the call fails with kind `timeout`. */
	maxStreamMs?: number;
	/** Allow an `http:` base URL (tests only); otherwise the base URL must be `https:`. */
	allowInsecure?: boolean;
	pauseBaseMs?: number;
	pauseCapMs?: number;
	/** Reads the organizer token; the only credential the lane ever sends. */
	organizerToken?: () => Promise<string | undefined>;
	/** Called when a 429 pauses the lane, so the pause survives a restart. */
	onPause?: (pausedUntil: number, nextBackoffMs: number) => void;
}

interface Queued {
	priority: Priority;
	request: LaneRequest;
	consume: (response: Response, context: LaneContext) => Promise<unknown>;
	signal?: AbortSignal;
	resolve: (value: unknown) => void;
	reject: (reason: unknown) => void;
	/** Removes the abort listener once the item left the queue. */
	detach?: () => void;
}

const MAX_RETRY_AFTER_MS = 86_400_000;
const aborted = () => new LichessError('aborted', 'request aborted');

function sleep(ms: number, signal: AbortSignal): Promise<void> {
	return new Promise((resolve, reject) => {
		if (signal.aborted) return reject(aborted());
		const onAbort = () => {
			clearTimeout(timer);
			reject(aborted());
		};
		const timer = setTimeout(() => {
			signal.removeEventListener('abort', onAbort);
			resolve();
		}, ms);
		signal.addEventListener('abort', onAbort, { once: true });
	});
}

/**
 * The single request lane (D-09): serialised, one `User-Agent`, minimum gap between calls,
 * a 429 pauses the whole lane (60 s, doubling to 15 min), jittered retries on network errors,
 * strict priorities. While paused, calls fail fast with kind `paused` instead of queueing.
 */
export class Lane {
	static #current: Lane | undefined;
	readonly #queues = new Map<Priority, Queued[]>(PRIORITIES.map((p) => [p, []]));
	readonly #shutdown = new AbortController();
	readonly #userAgent: string;
	readonly #baseUrl: string;
	readonly #fetch: typeof fetch;
	readonly #now: () => number;
	readonly #random: () => number;
	readonly #minGapMs: number;
	readonly #timeoutMs: number;
	readonly #maxStreamMs: number;
	readonly #retryBaseMs: number;
	readonly #pauseBaseMs: number;
	readonly #pauseCapMs: number;
	readonly #organizerToken?: () => Promise<string | undefined>;
	readonly #onPause?: (pausedUntil: number, nextBackoffMs: number) => void;
	#draining = false;
	#active = false;
	#lastEndAt = Number.NEGATIVE_INFINITY;
	#pausedUntil = 0;
	#backoffMs: number;

	constructor(options: LaneOptions) {
		if (!options.userAgent.trim()) {
			throw new Error('Lichess User-Agent is mandatory (set LICHESS_USER_AGENT)');
		}
		this.#userAgent = options.userAgent.trim();
		this.#baseUrl = (options.baseUrl ?? 'https://lichess.org').replace(/\/+$/, '');
		if (!this.#baseUrl.startsWith('https://') && !options.allowInsecure) {
			throw new Error('the Lichess base URL must be https');
		}
		this.#maxStreamMs = options.maxStreamMs ?? 600_000;
		this.#fetch = options.fetch ?? fetch;
		this.#now = options.now ?? Date.now;
		this.#random = options.random ?? Math.random;
		this.#minGapMs = options.minGapMs ?? 250;
		this.#timeoutMs = options.timeoutMs ?? 30_000;
		this.#retryBaseMs = options.retryBaseMs ?? 1000;
		this.#pauseBaseMs = options.pauseBaseMs ?? 60_000;
		this.#pauseCapMs = options.pauseCapMs ?? 900_000;
		this.#backoffMs = this.#pauseBaseMs;
		this.#organizerToken = options.organizerToken;
		this.#onPause = options.onPause;
		Lane.#current = this;
	}

	/**
	 * The lane of this process, if one is running. The sign-in path (`server/auth`) is the one
	 * sanctioned caller of Lichess outside the lane: it reads `isPaused()` and reports a 429
	 * here, so one pause covers every request this process sends to Lichess.
	 */
	static get current(): Lane | undefined {
		return Lane.#current;
	}

	/** A 429 seen outside the lane (the sign-in calls): pauses the lane like one of its own. */
	reportRateLimited(retryAfterMs?: number): void {
		this.#pause(retryAfterMs);
	}

	get pausedUntil(): number {
		return this.#pausedUntil;
	}

	isPaused(): boolean {
		return this.#now() < this.#pausedUntil;
	}

	/** Nothing running and nothing queued: the games export may start. */
	isIdle(): boolean {
		return !this.#active && !this.#draining && this.#size() === 0;
	}

	/** True when a call with a higher priority than `than` is queued (a long job should yield). */
	hasWaitingAbove(than: Priority): boolean {
		for (const priority of PRIORITIES) {
			if (priority === than) return false;
			if ((this.#queues.get(priority)?.length ?? 0) > 0) return true;
		}
		return false;
	}

	/** Re-applies a persisted pause after a restart. */
	restorePause(pausedUntil: number, backoffMs: number): void {
		this.#pausedUntil = Math.max(this.#pausedUntil, pausedUntil);
		this.#backoffMs = Math.min(this.#pauseCapMs, Math.max(this.#pauseBaseMs, backoffMs));
	}

	/** Aborts the call in flight, rejects everything queued and refuses new calls. */
	close(): void {
		if (Lane.#current === this) Lane.#current = undefined;
		this.#shutdown.abort();
		this.#flush(aborted());
	}

	request<T>(
		priority: Priority,
		request: LaneRequest,
		consume: (response: Response, context: LaneContext) => Promise<T>,
		signal?: AbortSignal
	): Promise<T> {
		if (this.#shutdown.signal.aborted || signal?.aborted) return Promise.reject(aborted());
		if (this.isPaused()) return Promise.reject(this.#pausedError());
		return new Promise<T>((resolve, reject) => {
			const item: Queued = {
				priority,
				request,
				consume,
				signal,
				resolve: resolve as (value: unknown) => void,
				reject
			};
			const queue = this.#queues.get(priority);
			if (signal) {
				const onAbort = () => {
					const index = queue?.indexOf(item) ?? -1;
					if (index < 0) return; // already running: the fetch itself is aborted
					queue?.splice(index, 1);
					reject(aborted());
				};
				signal.addEventListener('abort', onAbort, { once: true });
				item.detach = () => signal.removeEventListener('abort', onAbort);
			}
			queue?.push(item);
			if (!this.#draining) void this.#drain();
		});
	}

	#size(): number {
		let total = 0;
		for (const queue of this.#queues.values()) total += queue.length;
		return total;
	}

	#take(): Queued | undefined {
		for (const priority of PRIORITIES) {
			const next = this.#queues.get(priority)?.shift();
			if (next) return next;
		}
		return undefined;
	}

	#flush(reason: LichessError): void {
		for (const queue of this.#queues.values()) {
			for (const item of queue.splice(0)) {
				item.detach?.();
				item.reject(reason);
			}
		}
	}

	#pausedError(): LichessError {
		return new LichessError('paused', 'Lichess lane paused after a 429', {
			status: 429,
			pausedUntil: this.#pausedUntil
		});
	}

	async #drain(): Promise<void> {
		this.#draining = true;
		try {
			while (this.#size() > 0) {
				const wait = this.#lastEndAt + this.#minGapMs - this.#now();
				if (wait > 0) {
					try {
						await sleep(wait, this.#shutdown.signal);
					} catch {
						break;
					}
				}
				const next = this.#take();
				if (!next) break;
				next.detach?.();
				this.#active = true;
				try {
					next.resolve(await this.#execute(next));
				} catch (error) {
					next.reject(error);
				} finally {
					this.#active = false;
					this.#lastEndAt = this.#now();
				}
			}
		} finally {
			this.#draining = false;
		}
	}

	#pause(retryAfterMs: number | undefined): LichessError {
		// Retry-After may exceed the doubling cap (Lichess knows best), but not a day.
		const ms = Math.max(this.#backoffMs, Math.min(retryAfterMs ?? 0, MAX_RETRY_AFTER_MS));
		this.#pausedUntil = this.#now() + ms;
		this.#backoffMs = Math.min(this.#pauseCapMs, this.#backoffMs * 2);
		this.#onPause?.(this.#pausedUntil, this.#backoffMs);
		const error = this.#pausedError();
		this.#flush(error);
		return error;
	}

	#jitter(attempt: number): number {
		return Math.round(this.#retryBaseMs * 2 ** attempt * (0.5 + this.#random()));
	}

	async #execute(item: Queued): Promise<unknown> {
		const { request } = item;
		const retries = request.retries ?? (request.method === 'POST' ? 0 : 2);
		const url = new URL(this.#baseUrl + request.path);
		for (const [key, value] of Object.entries(request.query ?? {})) {
			url.searchParams.set(key, String(value));
		}
		let useToken = request.auth !== undefined;
		for (let attempt = 0; ; attempt++) {
			if (item.signal?.aborted || this.#shutdown.signal.aborted) throw aborted();
			const headers: Record<string, string> = {
				'User-Agent': this.#userAgent,
				Accept: 'application/json',
				...request.headers
			};
			let sentToken = false;
			if (useToken) {
				const token = await this.#organizerToken?.();
				if (token) {
					headers.Authorization = `Bearer ${token}`;
					sentToken = true;
				} else if (request.auth === 'organizer') {
					throw new LichessError('auth', 'no organizer token available');
				}
			}
			const controller = new AbortController();
			const abort = () => controller.abort();
			this.#shutdown.signal.addEventListener('abort', abort, { once: true });
			item.signal?.addEventListener('abort', abort, { once: true });
			const unlink = () => {
				this.#shutdown.signal.removeEventListener('abort', abort);
				item.signal?.removeEventListener('abort', abort);
			};
			let timedOut = false;
			const timer = setTimeout(() => {
				timedOut = true;
				controller.abort();
			}, request.timeoutMs ?? this.#timeoutMs);
			let response: Response;
			try {
				response = await this.#fetch(url, {
					method: request.method ?? 'GET',
					headers,
					body: request.body,
					signal: controller.signal,
					// A redirect would carry the Authorization header to another host.
					redirect: sentToken ? 'error' : 'follow'
				});
			} catch (cause) {
				clearTimeout(timer);
				unlink();
				if (item.signal?.aborted || this.#shutdown.signal.aborted) throw aborted();
				const failure = timedOut
					? new LichessError('timeout', 'request timed out', { cause })
					: new LichessError('network', 'network error', { cause });
				if (attempt >= retries) throw failure;
				await sleep(this.#jitter(attempt), this.#shutdown.signal);
				continue;
			}
			clearTimeout(timer);
			try {
				const { status } = response;
				if (status === 429) {
					void response.body?.cancel();
					const header = Number(response.headers.get('retry-after'));
					throw this.#pause(
						Number.isFinite(header) && header > 0 ? header * 1000 : undefined
					);
				}
				if (status === 401 && sentToken && request.auth === 'optional') {
					void response.body?.cancel();
					useToken = false;
					continue;
				}
				if (status === 401 || status === 403) {
					void response.body?.cancel();
					throw new LichessError(
						request.auth === 'organizer' ? 'auth' : 'http',
						`Lichess answered ${status}`,
						{ status }
					);
				}
				if (status >= 500 && attempt < retries) {
					void response.body?.cancel();
					await sleep(this.#jitter(attempt), this.#shutdown.signal);
					continue;
				}
				if (!response.ok) {
					void response.body?.cancel();
					throw new LichessError('http', `Lichess answered ${status}`, { status });
				}
				this.#backoffMs = this.#pauseBaseMs;
				let streamTimedOut = false;
				const streamTimer = setTimeout(() => {
					streamTimedOut = true;
					controller.abort();
				}, request.maxStreamMs ?? this.#maxStreamMs);
				try {
					return await item.consume(response, { signal: controller.signal });
				} catch (error) {
					if (streamTimedOut) {
						throw new LichessError('timeout', 'stream exceeded its maximum duration', {
							cause: error
						});
					}
					throw error;
				} finally {
					clearTimeout(streamTimer);
				}
			} finally {
				unlink();
				void response.body?.cancel().catch(() => undefined);
			}
		}
	}
}
