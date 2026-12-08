import { createHmac, randomBytes } from 'node:crypto';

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
 * `*User` by user id, `*Address` by the HMAC of an email address (`addressKey`), `*Global` one
 * ceiling for the route. The per-IP allowance is generous on purpose: Vietnamese mobile carriers
 * put many subscribers behind one address (CGNAT), so a low per-IP limit would lock real players
 * out; the per-address limits and the sign-in backoff are what stop guessing at one account.
 *
 * Turnstile hook point: when an `*Ip` limiter refuses, the form is where a Cloudflare Turnstile
 * challenge would be demanded instead of an outright 429.
 */
export const authLimits = {
	/** Google sign-in starts and callbacks. */
	oidcIp: createRateLimiter({ capacity: 30, refillPerSecond: 0.5 }),
	oidcGlobal: createRateLimiter({ capacity: 300, refillPerSecond: 5, maxKeys: 1 }),
	/** Email + password sign-in attempts. */
	signinIp: createRateLimiter({ capacity: 30, refillPerSecond: 0.5 }),
	signinAddress: createRateLimiter({ capacity: 10, refillPerSecond: 1 / 60 }),
	signinGlobal: createRateLimiter({ capacity: 300, refillPerSecond: 5, maxKeys: 1 }),
	/** Requests that send mail (sign-up link, reset link, email change). */
	mailIp: createRateLimiter({ capacity: 10, refillPerSecond: 1 / 60 }),
	/** Per destination address: over the limit, nothing is sent and the answer is the same. */
	mailAddress: createRateLimiter({ capacity: 3, refillPerSecond: 1 / 600 }),
	mailGlobal: createRateLimiter({ capacity: 200, refillPerSecond: 1, maxKeys: 1 }),
	/** Forms that redeem an emailed token (finish sign-up, new password, confirm email). */
	tokenIp: createRateLimiter({ capacity: 30, refillPerSecond: 0.5 }),
	/** Changes on `/me` that need the current password. */
	accountUser: createRateLimiter({ capacity: 10, refillPerSecond: 1 / 60 }),
	meIp: createRateLimiter({ capacity: 240, refillPerSecond: 4 }),
	meUser: createRateLimiter({ capacity: 60, refillPerSecond: 1 }),
	meGlobal: createRateLimiter({ capacity: 3000, refillPerSecond: 50, maxKeys: 1 })
} as const;

// Address keys only: random for the life of the process, never stored, never logged.
const ADDRESS_KEY = randomBytes(32);

/** The rate-limit key of an email address (already normalised): an HMAC, not the address. */
export const addressKey = (email: string): string =>
	createHmac('sha256', ADDRESS_KEY).update(email).digest('hex').slice(0, 32);

export type Backoff = {
	/** Refused while the key is locked out. */
	check(key: string, now: number): RateDecision;
	/** Counts a failure; past `freeFailures` the key is locked for a doubling delay. */
	fail(key: string, now: number): void;
	/** A success forgets the key. */
	succeed(key: string): void;
	reset(): void;
};

/**
 * Lockout backoff after repeated failures of one key (an email address): `freeFailures`
 * failures are free, then each one locks the key for `baseMs`, doubling up to `maxMs`. A key is
 * forgotten after `maxMs` without a failure. In memory, capped at `maxKeys` (oldest dropped):
 * the same rule applies to every address, whether or not an account exists, so the lockout says
 * nothing about existence.
 */
export function createBackoff(options: {
	freeFailures: number;
	baseMs: number;
	maxMs: number;
	maxKeys?: number;
}): Backoff {
	const { freeFailures, baseMs, maxMs, maxKeys = 20_000 } = options;
	const entries = new Map<string, { failures: number; lockedUntil: number; lastAt: number }>();
	return {
		check(key, now) {
			const entry = entries.get(key);
			if (!entry || entry.lockedUntil <= now) return { ok: true };
			return { ok: false, retryAfterSeconds: Math.ceil((entry.lockedUntil - now) / 1000) };
		},
		fail(key, now) {
			let entry = entries.get(key);
			if (entry && now - entry.lastAt > maxMs) entry = undefined;
			const failures = (entry?.failures ?? 0) + 1;
			const over = failures - freeFailures;
			const lockedUntil = over > 0 ? now + Math.min(maxMs, baseMs * 2 ** (over - 1)) : 0;
			entries.delete(key);
			if (entries.size >= maxKeys) {
				const oldest = entries.keys().next();
				if (!oldest.done) entries.delete(oldest.value);
			}
			entries.set(key, { failures, lockedUntil, lastAt: now });
		},
		succeed(key) {
			entries.delete(key);
		},
		reset() {
			entries.clear();
		}
	};
}

/** Sign-in lockout per email address: 5 free failures, then 30 s doubling up to 15 minutes. */
export const signinBackoff = createBackoff({
	freeFailures: 5,
	baseMs: 30_000,
	maxMs: 15 * 60_000
});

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
