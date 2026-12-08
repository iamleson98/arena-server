import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { flagReport, syncJob, user } from '../../src/lib/server/db/schema.ts';
import {
	flagRecomputeKey,
	profileRecheckKey,
	requestProfileRecheck,
	userProfilesTopJob
} from '../../src/lib/server/sync/jobs/userProfiles.ts';
import { ensureUsers } from '../../src/lib/server/sync/mirror.ts';
import { getState } from '../../src/lib/server/sync/state.ts';
import { createHarness, seedSeason, type Harness } from '../sync/harness.ts';

let h: Harness;
beforeEach(async () => {
	h = await createHarness();
	seedSeason(h.db);
});
afterEach(async () => {
	await h.close();
});

describe('the profile re-check queued by a refused sign-in', () => {
	it('is picked up by the profile sweep, which alone writes the flag, the report and the recompute key', async () => {
		h.mock.profile('dave').tosViolation = true;
		requestProfileRecheck(h.db, 'dave', h.clock.now);
		expect(getState(h.db, profileRecheckKey('dave'))).toBeDefined();

		await h.run(userProfilesTopJob);

		expect(h.db.select().from(user).where(eq(user.lichessId, 'dave')).get()?.tosViolation).toBe(
			true
		);
		expect(
			h.db
				.select()
				.from(flagReport)
				.all()
				.map((f) => [f.userId, f.createdBy])
		).toEqual([['dave', 'sync']]);
		expect(getState(h.db, flagRecomputeKey('dave'))).toBeDefined();
		expect(getState(h.db, profileRecheckKey('dave'))).toBeUndefined();
	});

	it('also checks a user who plays in no season, and clears the mark', async () => {
		ensureUsers(h.db, [{ id: 'eve', username: 'eve' }], h.clock.now);
		h.mock.profile('eve').disabled = true;
		requestProfileRecheck(h.db, 'eve', h.clock.now);
		const result = await h.run(userProfilesTopJob);
		expect(result.items).toBeGreaterThan(0);
		expect(h.db.select().from(user).where(eq(user.lichessId, 'eve')).get()?.disabled).toBe(
			true
		);
		expect(getState(h.db, profileRecheckKey('eve'))).toBeUndefined();
	});

	it('makes the 15-minute job due now and is safe to request twice', () => {
		const now = h.clock.now;
		h.db
			.insert(syncJob)
			.values({ name: 'user_profiles_top', cadenceMs: 900_000, nextRunAt: now + 900_000 })
			.onConflictDoUpdate({
				target: syncJob.name,
				set: { nextRunAt: now + 900_000 }
			})
			.run();
		requestProfileRecheck(h.db, 'dave', now);
		requestProfileRecheck(h.db, 'dave', now);
		expect(
			h.db.select().from(syncJob).where(eq(syncJob.name, 'user_profiles_top')).get()
				?.nextRunAt
		).toBe(now);
	});
});
