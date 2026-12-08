import { describe, expect, it } from 'vitest';
import {
	addressKey,
	authLimits,
	createRateLimiter,
	forgetSigninFailures,
	reentryKey,
	serviceBusy,
	signinBackoff,
	signinPair,
	takeAll,
	tooManyRequests,
	unknownClient
} from '../../src/lib/server/auth/rate-limit.ts';

describe('token bucket', () => {
	it('allows a burst, then refuses with a Retry-After, then refills', () => {
		const limiter = createRateLimiter({ capacity: 3, refillPerSecond: 0.5 });
		const t = 1_000_000;
		expect([1, 2, 3].map(() => limiter.take('a', t).ok)).toEqual([true, true, true]);
		expect(limiter.take('a', t)).toEqual({ ok: false, retryAfterSeconds: 2 });
		expect(limiter.take('a', t + 1000)).toEqual({ ok: false, retryAfterSeconds: 1 });
		expect(limiter.take('a', t + 2000).ok).toBe(true);
		expect(limiter.take('a', t + 2000).ok).toBe(false);
	});

	it('never refills past its capacity', () => {
		const limiter = createRateLimiter({ capacity: 2, refillPerSecond: 10 });
		expect(limiter.take('a', 0).ok).toBe(true);
		const results = [1, 2, 3].map(() => limiter.take('a', 3_600_000).ok);
		expect(results).toEqual([true, true, false]);
	});

	it('keeps keys independent', () => {
		const limiter = createRateLimiter({ capacity: 1, refillPerSecond: 0.1 });
		expect(limiter.take('a', 0).ok).toBe(true);
		expect(limiter.take('a', 0).ok).toBe(false);
		expect(limiter.take('b', 0).ok).toBe(true);
	});
});

describe('bounded memory', () => {
	it('holds at most maxKeys buckets however many distinct keys arrive', () => {
		const limiter = createRateLimiter({ capacity: 1, refillPerSecond: 0.001, maxKeys: 50 });
		for (let i = 0; i < 5000; i++) limiter.take(`flood${i}`, i);
		expect(limiter.size()).toBe(50);
	});

	it('never lets newcomers evict, reset or starve a key that already has a bucket', () => {
		const limiter = createRateLimiter({ capacity: 2, refillPerSecond: 0.001, maxKeys: 20 });
		const t = 10_000;
		limiter.take('victim', t);
		limiter.take('victim', t);
		expect(limiter.take('victim', t).ok).toBe(false); // the victim is limited
		for (let i = 0; i < 1000; i++) limiter.take(`flood${i}`, t + 1);
		expect(limiter.size()).toBeLessThanOrEqual(20);
		expect(limiter.take('victim', t + 2).ok).toBe(false); // still limited: not evicted
		// the key that held a bucket before the flood keeps its own allowance
		const quiet = createRateLimiter({ capacity: 2, refillPerSecond: 0.001, maxKeys: 20 });
		quiet.take('calm', t);
		for (let i = 0; i < 1000; i++) quiet.take(`flood${i}`, t + 1);
		expect(quiet.take('calm', t + 2).ok).toBe(true);
		expect(quiet.take('calm', t + 2).ok).toBe(false);
	});

	it('throttles newcomers through one shared overflow bucket while the map is full', () => {
		const limiter = createRateLimiter({ capacity: 2, refillPerSecond: 0.001, maxKeys: 5 });
		for (let i = 0; i < 5; i++) limiter.take(`k${i}`, 0);
		const outcomes = Array.from({ length: 6 }, (_, i) => limiter.take(`late${i}`, 1).ok);
		expect(outcomes).toEqual([true, true, false, false, false, false]);
		expect(limiter.size()).toBe(5);
	});

	it('sweeps idle buckets (not limited ones) at most once a second to make room', () => {
		const limiter = createRateLimiter({ capacity: 1, refillPerSecond: 1, maxKeys: 3 });
		limiter.take('a', 0);
		limiter.take('b', 0);
		limiter.take('c', 0);
		// by t=2s all three refilled: a newcomer sweeps them and gets its own bucket
		expect(limiter.take('d', 2000).ok).toBe(true);
		expect(limiter.size()).toBe(1);
	});
});

describe('route classes', () => {
	it('takeAll reports the first refusal and spends nothing after it', () => {
		const ip = createRateLimiter({ capacity: 5, refillPerSecond: 1 });
		const person = createRateLimiter({ capacity: 1, refillPerSecond: 1 });
		const global = createRateLimiter({ capacity: 5, refillPerSecond: 1 });
		const entries = [
			[ip, 'ip'],
			[person, 'user'],
			[global, '*']
		] as const;
		expect(takeAll(entries, 0).ok).toBe(true);
		expect(takeAll(entries, 0)).toEqual({ ok: false, retryAfterSeconds: 1 });
		expect(global.take('*', 0).ok).toBe(true); // 5 - 1 (first call) - 1 (this)
	});

	it('gives every route class its own capped map and a generous per-IP login allowance', () => {
		const limiters = Object.values(authLimits);
		expect(new Set(limiters).size).toBe(limiters.length);
		for (const limiter of limiters) limiter.reset();
		// CGNAT: a shared address can sign in a whole street before it is limited
		const burst = Array.from({ length: 30 }, () => authLimits.signinIp.take('shared', 0).ok);
		expect(burst.every(Boolean)).toBe(true);
		expect(authLimits.signinIp.take('shared', 0).ok).toBe(false);
		for (const limiter of limiters) limiter.reset();
	});

	it('answers 429 with Retry-After and a body that names no key', async () => {
		const response = tooManyRequests(7);
		expect(response.status).toBe(429);
		expect(response.headers.get('retry-after')).toBe('7');
		expect(response.headers.get('cache-control')).toBe('no-store');
		expect(await response.json()).toEqual({ error: 'rate_limited' });
	});

	it('answers 400 for an unknown client and 503 with Retry-After when busy', async () => {
		expect(unknownClient().status).toBe(400);
		const busy = serviceBusy(30);
		expect(busy.status).toBe(503);
		expect(busy.headers.get('retry-after')).toBe('30');
	});
});

describe('sign-in lockouts per (address, client)', () => {
	it('keeps one client locked without touching another, and forgets an account on reset', () => {
		signinBackoff.reset();
		for (const limiter of Object.values(authLimits)) limiter.reset();
		const address = addressKey('quan@example.org');
		const attacker = signinPair(address, 'ip:attacker');
		const owner = signinPair(address, 'device:owner-nonce');
		const elsewhere = signinPair(addressKey('other@example.org'), 'ip:attacker');
		for (let i = 0; i < 6; i++) {
			signinBackoff.fail(attacker, 1000);
			signinBackoff.fail(elsewhere, 1000);
		}
		expect(signinBackoff.check(attacker, 1001).ok).toBe(false);
		expect(signinBackoff.check(owner, 1001).ok).toBe(true);
		for (let i = 0; i < 10; i++) {
			authLimits.signinClient.take(attacker, 1000);
			authLimits.signinDevice.take(owner, 1000);
		}
		expect(authLimits.signinClient.take(attacker, 1000).ok).toBe(false);
		expect(authLimits.signinDevice.take(owner, 1000).ok).toBe(false);
		for (let i = 0; i < 30; i++) authLimits.signinAddress.take(address, 1000);
		expect(authLimits.signinAddress.take(address, 1000).ok).toBe(false);
		// password re-entry on /me, per account
		for (const userId of [7, 8]) {
			for (let i = 0; i < 6; i++) signinBackoff.fail(reentryKey(userId), 1000);
		}
		expect(signinBackoff.check(reentryKey(7), 1001).ok).toBe(false);

		forgetSigninFailures(address, 7);
		expect(signinBackoff.check(attacker, 1001).ok).toBe(true);
		expect(authLimits.signinClient.take(attacker, 1000).ok).toBe(true);
		expect(authLimits.signinDevice.take(owner, 1000).ok).toBe(true);
		expect(authLimits.signinAddress.take(address, 1000).ok).toBe(true);
		expect(signinBackoff.check(reentryKey(7), 1001).ok).toBe(true);
		// another address and another account keep their lockouts
		expect(signinBackoff.check(elsewhere, 1001).ok).toBe(false);
		expect(signinBackoff.check(reentryKey(8), 1001).ok).toBe(false);
		signinBackoff.reset();
		for (const limiter of Object.values(authLimits)) limiter.reset();
	});

	it('sizes the global sign-in limits from the measured hashing rate (CAPACITY.md)', () => {
		for (const [limiter, burst, perSecond] of [
			[authLimits.signinGlobal, 100, 20],
			[authLimits.signinDeviceGlobal, 25, 5]
		] as const) {
			limiter.reset();
			const first = Array.from({ length: burst }, () => limiter.take('*', 0).ok);
			expect(first.every(Boolean)).toBe(true);
			expect(limiter.take('*', 0)).toEqual({ ok: false, retryAfterSeconds: 1 });
			const refilled = Array.from(
				{ length: perSecond + 1 },
				() => limiter.take('*', 1000).ok
			);
			expect(refilled.filter(Boolean)).toHaveLength(perSecond);
			limiter.reset();
		}
	});
});
