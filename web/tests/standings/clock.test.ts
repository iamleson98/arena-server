import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { asc, eq } from 'drizzle-orm';
import { auditLog, outbox, season, seasonStanding } from '../../src/lib/server/db/schema.ts';
import { applyDueTransitions, seasonClockJob } from '../../src/lib/server/standings/clock.ts';
import { Scheduler } from '../../src/lib/server/sync/scheduler.ts';
import type { JobContext } from '../../src/lib/server/sync/types.ts';
import {
	DAY,
	ENDS_AT,
	SEASON_ID,
	T0,
	addFinalSnapshot,
	addTournament,
	addResults,
	seedRace,
	seedSeason,
	tempDb,
	type TestDb
} from './world.ts';

let t: TestDb;
let users: number[];
beforeEach(() => {
	t = tempDb();
	users = seedSeason(t.db, { status: 'scheduled' });
});
afterEach(() => {
	vi.useRealTimers();
	t.close();
});

const row = () => t.db.select().from(season).where(eq(season.id, SEASON_ID)).get()!;
const transitions = () =>
	t.db
		.select()
		.from(auditLog)
		.where(eq(auditLog.action, 'season.transition'))
		.orderBy(asc(auditLog.seq))
		.all()
		.map((a) => `${a.payload.from}>${a.payload.to}`);
const purges = () =>
	t.db
		.select()
		.from(outbox)
		.all()
		.map((o) => o.dedupeKey)
		.sort();

describe('season_clock', () => {
	it('compares now with the persisted deadlines and moves one state at a time', () => {
		addTournament(t.db, 'running', { startsAt: ENDS_AT - DAY, status: 'started' });
		expect(applyDueTransitions(t.db, T0 - 1)).toBe(0);
		expect(row().status).toBe('scheduled');
		expect(applyDueTransitions(t.db, T0)).toBe(1);
		expect(row().status).toBe('live');
		expect(applyDueTransitions(t.db, ENDS_AT - 1)).toBe(0);
		expect(applyDueTransitions(t.db, ENDS_AT)).toBe(1);
		expect(row().status).toBe('closing');
	});

	it('replays an overdue season in order at boot, freezes once and never skips a state', () => {
		seedRace(t.db, users);
		const now = ENDS_AT + 30 * DAY;
		expect(applyDueTransitions(t.db, now)).toBe(3);
		expect(transitions()).toEqual(['scheduled>live', 'live>closing', 'closing>review']);
		const r = row();
		expect(r.status).toBe('review');
		expect(r.frozenAt).toBe(now);
		// every tournament finished before ends_at: the hold runs from ends_at
		expect(r.reviewEndsAt).toBe(ENDS_AT + 7 * DAY);
		expect(t.db.select().from(seasonStanding).all()).toHaveLength(10);
	});

	it('is idempotent: running again changes nothing and queues nothing twice', () => {
		seedRace(t.db, users);
		const now = ENDS_AT + 30 * DAY;
		applyDueTransitions(t.db, now);
		const before = { season: row(), audits: transitions(), outbox: purges() };
		expect(applyDueTransitions(t.db, now)).toBe(0);
		expect(applyDueTransitions(t.db, now + DAY)).toBe(0);
		expect({ season: row(), audits: transitions(), outbox: purges() }).toEqual(before);
	});

	it('treats a transition another writer already applied as a no-op (compare-and-set)', () => {
		t.db.update(season).set({ status: 'closing' }).run();
		expect(applyDueTransitions(t.db, ENDS_AT + DAY)).toBe(1);
		expect(transitions()).toEqual(['closing>review']);
		expect(row().frozenAt).toBe(ENDS_AT + DAY);
	});

	it('queues one cf_purge per transition with a dedupe key', () => {
		seedRace(t.db, users);
		applyDueTransitions(t.db, ENDS_AT + 30 * DAY);
		expect(purges()).toEqual([
			`cf_purge:season:${SEASON_ID}:closing`,
			`cf_purge:season:${SEASON_ID}:live`,
			`cf_purge:season:${SEASON_ID}:review`
		]);
		const first = t.db.select().from(outbox).all()[0]!;
		expect(first.kind).toBe('cf_purge');
		expect(first.payload).toEqual({
			paths: ['/', '/en', '/standings', '/en/standings', '/tournaments', '/api/season/status']
		});
		expect(first.status).toBe('pending');
	});

	it('holds closing until every season tournament is finished and re-synced', () => {
		addTournament(t.db, 'running', { startsAt: ENDS_AT - DAY, status: 'started' });
		addTournament(t.db, 'done', { startsAt: ENDS_AT - 2 * DAY });
		addResults(t.db, 'done', users);
		// well inside the 3 h cap: a running tournament still holds the season open
		const early = ENDS_AT + 3_600_000;
		applyDueTransitions(t.db, early);
		expect(row().status).toBe('closing');
		// finished but its final re-sync has not happened
		applyDueTransitions(t.db, early + 1000);
		expect(row().status).toBe('closing');
		addFinalSnapshot(t.db, 'done', ENDS_AT - 2 * DAY + 3 * 3_600_000);
		// the cap passes: the tournament that never finished is void-settled
		applyDueTransitions(t.db, ENDS_AT + 4 * 3_600_000);
		expect(row().status).toBe('review');
	});

	it('never leaves review by itself', () => {
		seedRace(t.db, users);
		applyDueTransitions(t.db, ENDS_AT + 30 * DAY);
		expect(applyDueTransitions(t.db, ENDS_AT + 400 * DAY)).toBe(0);
		expect(row().status).toBe('review');
	});

	it('runs as a scheduler job and survives a clock jump past every deadline', async () => {
		vi.useFakeTimers();
		seedRace(t.db, users);
		const clock = { now: T0 - DAY };
		const scheduler = new Scheduler({
			db: t.db,
			jobs: [seasonClockJob],
			context: { db: t.db } as unknown as Omit<JobContext, 'now' | 'signal'>,
			now: () => clock.now
		});
		scheduler.start();
		await scheduler.tick();
		await scheduler.settled();
		expect(row().status).toBe('scheduled');
		clock.now = ENDS_AT + 30 * DAY;
		await scheduler.tick();
		await scheduler.settled();
		expect(row().status).toBe('review');
		await scheduler.stop();
	});

	it('reports idle ticks as skipped so no sync_run row is written per second', async () => {
		const context = { db: t.db, now: () => T0 - DAY } as unknown as JobContext;
		await expect(seasonClockJob.run(context)).resolves.toEqual({ items: 0, skipped: true });
		const due = { db: t.db, now: () => T0 } as unknown as JobContext;
		await expect(seasonClockJob.run(due)).resolves.toEqual({ items: 1 });
	});
});
