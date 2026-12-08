import { describe, expect, it } from 'vitest';
import { loopDelay } from '../src/lib/server/http/loop-delay.ts';

describe('loopDelay', () => {
	it('reports the event-loop delay without the sampling interval', async () => {
		expect(loopDelay()).toEqual({ p99Ms: expect.any(Number), maxMs: expect.any(Number) });
		await new Promise((resolve) => setTimeout(resolve, 100));
		const blocked = Date.now();
		while (Date.now() - blocked < 80);
		await new Promise((resolve) => setTimeout(resolve, 100));
		const { p99Ms, maxMs } = loopDelay();
		expect(maxMs).toBeGreaterThanOrEqual(50);
		expect(p99Ms).toBeGreaterThanOrEqual(0);
		expect(p99Ms).toBeLessThanOrEqual(maxMs);
	});
});
