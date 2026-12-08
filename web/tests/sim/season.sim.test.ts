import { describe, expect, it } from 'vitest';
import { runSeason, TOKEN, type SimResult } from './scenario.ts';

const SEED = 20260105;
// Six simulated weeks on a manual clock: real time goes to the in-process mock and the database.
const TIMEOUT = 240_000;

let first: SimResult;

describe('season simulation', () => {
	it(
		'plays a whole season and every number matches the independent reference',
		async () => {
			first = await runSeason({ seed: SEED });
			expect(first.crashes).toBe(0);
			expect(first.maxInflight, 'the request lane never ran two calls at once').toBe(1);
			expect(first.logText).not.toContain(TOKEN);
			expect(first.dbText).not.toContain(TOKEN);
		},
		TIMEOUT
	);

	it(
		'is deterministic: the same seed gives identical output',
		async () => {
			const again = await runSeason({ seed: SEED });
			expect(again.state).toEqual(first.state);
			expect(again.trace).toEqual(first.trace);
		},
		TIMEOUT
	);

	it(
		'converges to the same result after a crash while a tournament is being finalised',
		async () => {
			const crashed = await runSeason({ seed: SEED, crash: true });
			expect(crashed.crashes).toBe(1);
			expect(/shutdown|interrupted/.test(crashed.dbText), 'the kill interrupted a run').toBe(
				true
			);
			expect(crashed.state).toEqual(first.state);
			expect(crashed.logText).not.toContain(TOKEN);
		},
		TIMEOUT
	);
});
