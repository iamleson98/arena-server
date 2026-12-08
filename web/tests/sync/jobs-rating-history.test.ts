import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { tournament, tournamentResult, user } from '../../src/lib/server/db/schema.ts';
import { RECOMPUTE_FLAG_PREFIX } from '../../src/lib/server/sync/jobs/userProfiles.ts';
import { ratingHistoryJob } from '../../src/lib/server/sync/jobs/ratingHistory.ts';
import { listState } from '../../src/lib/server/sync/state.ts';
import { createHarness, seedSeason, SEASON_ID, type Harness } from './harness.ts';

let h: Harness;
beforeEach(async () => {
	h = await createHarness();
	seedSeason(h.db);
});
afterEach(async () => {
	await h.close();
});

describe('rating_history', () => {
	it('flags the season for a recompute when a snapshot settles a pending bracket result', async () => {
		h.mock.data.ratingHistory.alice = [{ name: 'Blitz', points: [[2026, 9, 1, 1700]] }];
		h.db
			.insert(tournament)
			.values({
				id: 'capped',
				lichessId: 'capped01',
				kind: 'arena',
				seasonId: SEASON_ID,
				name: 'Capped',
				clock: '180+0',
				startsAt: h.clock.now,
				status: 'started',
				createdByPortal: true,
				perf: 'blitz',
				bracketCap: 1800
			})
			.run();
		expect(h.db.select().from(user).all().length).toBeGreaterThan(0);
		h.db
			.insert(tournamentResult)
			.values({
				tournamentId: 'capped',
				userId: 'alice',
				lichessRank: 1,
				score: 10,
				fetchedAt: h.clock.now
			})
			.run();
		expect(listState(h.db, RECOMPUTE_FLAG_PREFIX)).toHaveLength(0);
		expect((await h.run(ratingHistoryJob)).items).toBe(1);
		const flags = listState(h.db, RECOMPUTE_FLAG_PREFIX);
		expect(flags).toHaveLength(1);
		expect(JSON.parse(flags[0]!.value)).toEqual({ at: h.clock.now, seasonId: SEASON_ID });
	});

	it('flags nothing when no snapshot was written', async () => {
		expect((await h.run(ratingHistoryJob)).skipped).toBe(true);
		expect(listState(h.db, RECOMPUTE_FLAG_PREFIX)).toHaveLength(0);
	});
});
