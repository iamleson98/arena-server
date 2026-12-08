import { createRateLimiter } from '../rate-limit.ts';

/**
 * Per attempt, on top of the lockout (5 wrong codes lock the account for 15 minutes, and that is
 * what bounds guessing): a code attempt costs a token from the caller's address, from the account
 * and from one ceiling for the whole route, so these only bound the load a flood can put on the
 * database. In memory and per process, like the sign-in limiters.
 */
export const stepUpLimits = {
	verifyIp: createRateLimiter({ capacity: 40, refillPerSecond: 0.5 }),
	verifyUser: createRateLimiter({ capacity: 20, refillPerSecond: 0.2 }),
	verifyGlobal: createRateLimiter({ capacity: 120, refillPerSecond: 2, maxKeys: 1 }),
	enrolIp: createRateLimiter({ capacity: 10, refillPerSecond: 1 / 30 }),
	enrolUser: createRateLimiter({ capacity: 6, refillPerSecond: 1 / 30 }),
	enrolGlobal: createRateLimiter({ capacity: 30, refillPerSecond: 0.5, maxKeys: 1 })
} as const;
