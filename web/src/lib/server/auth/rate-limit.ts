export type RateDecision = { ok: true } | { ok: false; retryAfterSeconds: number };

export type RateLimiter = {
	/** Spends one token of `key`'s bucket. */
	take(key: string, now?: number): RateDecision;
	/** Buckets currently held (the overflow bucket not included). */
	size(): number;
	reset(): void;
};

type Bucket = { tokens: number; updatedAt: number };

/**
 * In-memory token bucket per key. The map is capped at `maxKeys`. When it is full, only idle
 * buckets (fully refilled, so dropping one loses nothing) are swept, at most once a second;
 * a key that still finds no room shares one overflow bucket. A flood of new keys therefore
 * throttles newcomers and never evicts, resets or starves a key that already holds a bucket.
 */
export function createRateLimiter(options: {
	capacity: number;
	refillPerSecond: number;
	maxKeys?: number;
}): RateLimiter {
	const { capacity, refillPerSecond, maxKeys = 10_000 } = options;
	const buckets = new Map<string, Bucket>();
	let overflow: Bucket | undefined;
	let lastSweep = 0;

	const refilled = (bucket: Bucket, now: number): number =>
		Math.min(
			capacity,
			bucket.tokens + (Math.max(0, now - bucket.updatedAt) / 1000) * refillPerSecond
		);

	const sweep = (now: number) => {
		if (now - lastSweep < 1000) return;
		lastSweep = now;
		for (const [key, bucket] of buckets)
			if (refilled(bucket, now) >= capacity) buckets.delete(key);
	};

	const spend = (bucket: Bucket, now: number): RateDecision => {
		const tokens = refilled(bucket, now);
		bucket.updatedAt = now;
		if (tokens >= 1) {
			bucket.tokens = tokens - 1;
			return { ok: true };
		}
		bucket.tokens = tokens;
		return { ok: false, retryAfterSeconds: Math.ceil((1 - tokens) / refillPerSecond) };
	};

	return {
		take(key, now = Date.now()) {
			let bucket = buckets.get(key);
			if (!bucket) {
				if (buckets.size >= maxKeys) sweep(now);
				if (buckets.size >= maxKeys) {
					overflow ??= { tokens: capacity, updatedAt: now };
					return spend(overflow, now);
				}
				bucket = { tokens: capacity, updatedAt: now };
				buckets.set(key, bucket);
			}
			return spend(bucket, now);
		},
		size: () => buckets.size,
		reset() {
			buckets.clear();
			overflow = undefined;
			lastSweep = 0;
		}
	};
}

/** Takes from each (limiter, key) pair in order and returns the first refusal. */
export function takeAll(
	entries: readonly (readonly [RateLimiter, string])[],
	now: number
): RateDecision {
	for (const [limiter, key] of entries) {
		const decision = limiter.take(key, now);
		if (!decision.ok) return decision;
	}
	return { ok: true };
}

/** The key of a limiter that guards a whole route class, whoever asks. */
export const GLOBAL = '*';

/**
 * Per route class, each with its own capped map: `*Ip` keyed by the caller (`clientKey`),
 * `meUser` by Lichess id, `*Global` one ceiling for the route. The per-IP allowance is generous
 * on purpose: Vietnamese mobile carriers put many subscribers behind one address (CGNAT), so a
 * low per-IP limit would lock real players out.
 *
 * Turnstile hook point: when `loginIp` (or `callbackIp`) refuses, `/auth/login` is where a
 * Cloudflare Turnstile challenge would be demanded instead of an outright 429.
 */
export const authLimits = {
	loginIp: createRateLimiter({ capacity: 30, refillPerSecond: 0.5 }),
	loginGlobal: createRateLimiter({ capacity: 300, refillPerSecond: 5, maxKeys: 1 }),
	callbackIp: createRateLimiter({ capacity: 30, refillPerSecond: 0.5 }),
	callbackGlobal: createRateLimiter({ capacity: 300, refillPerSecond: 5, maxKeys: 1 }),
	meIp: createRateLimiter({ capacity: 240, refillPerSecond: 4 }),
	meUser: createRateLimiter({ capacity: 60, refillPerSecond: 1 }),
	meGlobal: createRateLimiter({ capacity: 3000, refillPerSecond: 50, maxKeys: 1 })
} as const;

const JSON_HEADERS = { 'content-type': 'application/json', 'cache-control': 'no-store' };

/** A 429 with `Retry-After`; the body never says which key was limited. */
export const tooManyRequests = (retryAfterSeconds: number): Response =>
	new Response(JSON.stringify({ error: 'rate_limited' }), {
		status: 429,
		headers: { ...JSON_HEADERS, 'retry-after': String(retryAfterSeconds) }
	});

/** The caller's address cannot be determined (production only): refused, never pooled. */
export const unknownClient = (): Response =>
	new Response(JSON.stringify({ error: 'bad_request' }), { status: 400, headers: JSON_HEADERS });

/** Overload protection (too many pending sign-ins): 503 with `Retry-After`. */
export const serviceBusy = (retryAfterSeconds: number): Response =>
	new Response(JSON.stringify({ error: 'busy' }), {
		status: 503,
		headers: { ...JSON_HEADERS, 'retry-after': String(retryAfterSeconds) }
	});
