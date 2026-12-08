import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	auditLog,
	season,
	seasonParticipant,
	seasonStanding,
	user
} from '../../src/lib/server/db/schema.ts';
import { approveParticipant, removeParticipant } from '../../src/lib/server/participation/index.ts';
import { resetDirty, officialDirty } from '../../src/lib/server/standings/dirty.ts';
import { standingsRecomputeJob } from '../../src/lib/server/standings/jobs.ts';
import { loadSeason } from '../../src/lib/server/standings/loader.ts';
import {
	persistIfCurrent,
	recomputeSeason,
	scoreLoaded
} from '../../src/lib/server/standings/recompute.ts';
import {
	disqualify,
	finaliseSeason,
	reinstateParticipant
} from '../../src/lib/server/standings/service.ts';
import { recomputeKey } from '../../src/lib/server/sync/jobs/tournamentFinalize.ts';
import { setJson } from '../../src/lib/server/sync/state.ts';
import type { JobContext } from '../../src/lib/server/sync/types.ts';
import {
	DAY,
	ENDS_AT,
	SEASON_ID,
	addFinalSnapshot,
	seedRace,
	seedSeason,
	tempDb,
	type TestDb
} from '../standings/world.ts';

// The recompute job loads, scores and writes in separate steps. Anything that writes the standings
// in between (a disqualification, the final) moves `season.standings_rev`, and the job must then
// store nothing: no stale rows, no audit row after the final.
const NOW = ENDS_AT + 30 * DAY;

// the job yields to the loop between its steps; a test can act in one of those gaps
const gap = vi.hoisted(() => ({ run: null as null | (() => void), at: 0, calls: 0 }));
vi.mock('../../src/lib/server/sync/mirror.ts', async (original) => {
	const actual = await original<typeof import('../../src/lib/server/sync/mirror.ts')>();
	return {
		...actual,
		yieldToLoop: async () => {
			gap.calls += 1;
			if (gap.run && gap.calls === gap.at) gap.run();
		}
	};
});

let t: TestDb;
let users: string[];
beforeEach(() => {
	t = tempDb();
	users = seedSeason(t.db);
	seedRace(t.db, users);
	t.db
		.update(season)
		.set({ status: 'review', frozenAt: ENDS_AT, reviewEndsAt: ENDS_AT + 7 * DAY })
		.run();
	for (const id of ['t1', 't2', 't3', 't4', 't5']) addFinalSnapshot(t.db, id, NOW - 600_000);
	t.db
		.update(user)
		.set({ lastProfileSyncAt: NOW - 300_000 })
		.run();
	recomputeSeason(t.db, SEASON_ID, NOW - 10_000);
	gap.run = null;
	gap.calls = 0;
	resetDirty();
});
afterEach(() => {
	resetDirty();
	t.close();
});

const rev = () => t.db.select().from(season).get()!.standingsRev;
const standingIds = () =>
	t.db
		.select()
		.from(seasonStanding)
		.all()
		.map((r) => r.userId)
		.sort();
const auditCount = () => t.db.select().from(auditLog).all().length;

describe('season.standings_rev', () => {
	it('moves with every write of the standings', () => {
		let before = rev();
		const moved = (): boolean => {
			const now = rev() > before;
			before = rev();
			return now;
		};
		recomputeSeason(t.db, SEASON_ID, NOW);
		expect(moved()).toBe(true);
		disqualify(t.db, SEASON_ID, 'u05', 'engine', 'owner', NOW);
		expect(moved()).toBe(true);
		reinstateParticipant(t.db, SEASON_ID, 'u05', 'appeal', 'owner', NOW + 1);
		expect(moved()).toBe(true);
		t.db.update(season).set({ frozenAt: null }).run(); // an exit while the season is not frozen
		removeParticipant(
			t.db,
			{ seasonId: SEASON_ID, userId: 'u06', reason: 'asked' },
			'owner',
			NOW
		);
		expect(moved()).toBe(true);
		t.db
			.update(seasonParticipant)
			.set({ status: 'pending' })
			.where(eq(seasonParticipant.userId, 'u07'))
			.run();
		expect(
			approveParticipant(t.db, { seasonId: SEASON_ID, userId: 'u07' }, 'owner', NOW)
		).toMatchObject({
			ok: true,
			changed: true
		});
		expect(moved()).toBe(true);
		t.db.update(season).set({ frozenAt: ENDS_AT }).run();
		expect(finaliseSeason(t.db, SEASON_ID, 'owner', undefined, NOW).kind).toBe('ok');
		expect(moved()).toBe(true);
	});

	it('persistIfCurrent stores nothing after a disqualification that came between load and write', () => {
		const loaded = loadSeason(t.db, SEASON_ID)!;
		const scored = scoreLoaded(loaded);
		if (!scored.ok) throw new Error('score');
		disqualify(t.db, SEASON_ID, 'u03', 'engine', 'owner', NOW);
		const rows = standingIds();
		const audits = auditCount();
		expect(t.db.transaction((tx) => persistIfCurrent(tx, loaded, scored.value, NOW + 1))).toBe(
			'stale'
		);
		expect(standingIds()).toEqual(rows);
		expect(rows).not.toContain('u03');
		expect(auditCount()).toBe(audits);
	});

	it('persistIfCurrent stores nothing once the season is final: no audit row after season.finalise', () => {
		const loaded = loadSeason(t.db, SEASON_ID)!;
		const scored = scoreLoaded(loaded);
		if (!scored.ok) throw new Error('score');
		expect(finaliseSeason(t.db, SEASON_ID, 'owner', undefined, NOW).kind).toBe('ok');
		const audits = auditCount();
		expect(t.db.transaction((tx) => persistIfCurrent(tx, loaded, scored.value, NOW + 1))).toBe(
			'stale'
		);
		expect(auditCount()).toBe(audits);
		const last = t.db.select().from(auditLog).all().at(-1)!;
		expect(last.action).not.toBe('podium.provisional_changed');
	});

	it('writes when nothing moved, and the job notices a stale write and goes again', async () => {
		const ctx = { db: t.db, now: () => NOW } as unknown as JobContext;
		const flag = () =>
			setJson(
				t.db,
				recomputeKey('t1'),
				{ at: NOW - 60_000, seasonId: SEASON_ID, step: 0 },
				NOW - 60_000
			);
		flag();
		await expect(standingsRecomputeJob.run(ctx)).resolves.toEqual({ items: 1 });

		// a disqualification lands in the gap between the job's load and its write
		flag();
		gap.calls = 0;
		gap.at = 3; // yields: before the load, after the load, after the score
		gap.run = () => void disqualify(t.db, SEASON_ID, 'u04', 'engine', 'owner', NOW);
		const dqRev = rev();
		await expect(standingsRecomputeJob.run(ctx)).resolves.toEqual({ items: 0 });
		expect(rev()).toBe(dqRev + 1); // only the disqualification wrote
		expect(standingIds()).not.toContain('u04'); // the disqualification's own recompute stands
		expect(officialDirty.has(SEASON_ID)).toBe(true); // and the season is marked to compute again
		gap.run = null;
		flag();
		await expect(standingsRecomputeJob.run(ctx)).resolves.toEqual({ items: 1 });
	});

	it('the job writes nothing when the final came between load and write', async () => {
		const ctx = { db: t.db, now: () => NOW } as unknown as JobContext;
		setJson(
			t.db,
			recomputeKey('t1'),
			{ at: NOW - 60_000, seasonId: SEASON_ID, step: 0 },
			NOW - 60_000
		);
		gap.calls = 0;
		gap.at = 3;
		gap.run = () => void finaliseSeason(t.db, SEASON_ID, 'owner', undefined, NOW);
		await expect(standingsRecomputeJob.run(ctx)).resolves.toEqual({ items: 0 });
		const finalAt = t.db
			.select()
			.from(auditLog)
			.all()
			.findLast((r) => r.action === 'season.finalise')!;
		expect(
			t.db
				.select()
				.from(auditLog)
				.all()
				.filter((r) => r.seq > finalAt.seq)
		).toEqual([]);
		expect(t.db.select().from(season).get()?.status).toBe('final');
	});
});
