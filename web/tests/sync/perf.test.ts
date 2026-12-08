import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { seasonParticipant, tournament, tournamentResult } from '../../src/lib/server/db/schema.ts';
import { teamMembersJob } from '../../src/lib/server/sync/jobs/teamMembers.ts';
import { tournamentFinalizeJob } from '../../src/lib/server/sync/jobs/tournamentFinalize.ts';
import { tournamentsDiscoverJob } from '../../src/lib/server/sync/jobs/tournamentsDiscover.ts';
import { userProfilesJob } from '../../src/lib/server/sync/jobs/userProfiles.ts';
import { ensureUsers } from '../../src/lib/server/sync/mirror.ts';
import { createHarness, SEASON_ID, seedSeason, type Harness } from './harness.ts';

// The longest synchronous database step and the event-loop lag around the three big steps.
// The mock Lichess runs in the same process, so the lag figure includes its own streaming work;
// the transaction figure is the sync engine's own longest uninterrupted block.
const BUDGET_TXN_MS = 100; // ceiling that holds on a loaded CI box; typical figures are 2-10 ms

let h: Harness;
beforeEach(async () => {
	h = await createHarness();
	seedSeason(h.db);
});
afterEach(async () => {
	await h.close();
});

async function measure<T>(work: () => Promise<T>) {
	let longestTxn = 0;
	const original = h.db.transaction.bind(h.db) as (...args: unknown[]) => unknown;
	(h.db as unknown as { transaction: unknown }).transaction = (...args: unknown[]) => {
		const started = performance.now();
		try {
			return original(...args);
		} finally {
			longestTxn = Math.max(longestTxn, performance.now() - started);
		}
	};
	let lag = 0;
	let last = performance.now();
	const timer = setInterval(() => {
		const at = performance.now();
		lag = Math.max(lag, at - last - 1);
		last = at;
	}, 1);
	try {
		await work();
	} finally {
		clearInterval(timer);
		(h.db as unknown as { transaction: unknown }).transaction = original;
	}
	return { longestTxn, lag };
}

const report = (label: string, figures: { longestTxn: number; lag: number }) =>
	process.stdout.write(
		`[perf] ${label}: longest sync transaction ${figures.longestTxn.toFixed(1)} ms, event-loop lag ${figures.lag.toFixed(1)} ms\n`
	);

describe('event-loop cost of the big steps', () => {
	it('finalises 5 000 rows (first final and a re-sync where every row changed)', async () => {
		const arena = h.mock.arena('fin00001');
		arena.results = Array.from({ length: 5000 }, (_, i) => ({
			rank: i + 1,
			score: 5000 - i,
			rating: 1500,
			username: `player${i}`,
			performance: 1500,
			scores: '2020'
		}));
		arena.startsAt = h.clock.now - 65 * 60_000;
		await h.run(tournamentsDiscoverJob);
		h.db
			.update(tournament)
			.set({ status: 'started' })
			.where(eq(tournament.lichessId, 'man00001'))
			.run();
		h.db
			.update(tournament)
			.set({ status: 'started' })
			.where(eq(tournament.lichessId, 'swiss001'))
			.run();
		const first = await measure(() => h.run(tournamentFinalizeJob));
		report('finalize 5000 rows (first final)', first);
		const id = h.db.select().from(tournament).where(eq(tournament.lichessId, 'fin00001')).get()!
			.id;
		expect(
			h.db.select().from(tournamentResult).where(eq(tournamentResult.tournamentId, id)).all()
		).toHaveLength(5000);
		arena.results.forEach((r) => (r.score += 1));
		h.clock.now += 600_000;
		const resync = await measure(() => h.run(tournamentFinalizeJob));
		report('finalize 5000 rows (re-sync, all changed)', resync);
		expect(first.longestTxn).toBeLessThan(BUDGET_TXN_MS);
		expect(resync.longestTxn).toBeLessThan(BUDGET_TXN_MS);
	});

	it('applies 300 profiles', async () => {
		const ids = Array.from({ length: 300 }, (_, i) => `player${i}`);
		ensureUsers(
			h.db,
			ids.map((id) => ({ id, username: id })),
			h.clock.now
		);
		for (const userId of ids) {
			h.db
				.insert(seasonParticipant)
				.values({ seasonId: SEASON_ID, userId, joinedAt: 1, status: 'active' })
				.run();
		}
		h.mock.data.profiles = ids.map((id) => ({
			...h.mock.profile('alice'),
			id,
			username: id
		}));
		const figures = await measure(() => h.run(userProfilesJob));
		report('applyProfiles 300 users', figures);
		expect(figures.longestTxn).toBeLessThan(BUDGET_TXN_MS);
	});

	it('mirrors a 4 999-member roster', async () => {
		h.mock.data.members = Array.from({ length: 4999 }, (_, i) => ({
			id: `member${i}`,
			name: `Member${i}`,
			joinedTeamAt: h.clock.now - i
		}));
		const figures = await measure(() => h.run(teamMembersJob));
		report('team roster 4999 members', figures);
		expect(figures.longestTxn).toBeLessThan(BUDGET_TXN_MS);
	});
});
