import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { podium } from '../../src/lib/server/season/eligibility.ts';
import { liveProjection } from '../../src/lib/server/season/projection.ts';
import type { ProjectionInput } from '../../src/lib/server/season/projection.ts';
import { seasonStandings } from '../../src/lib/server/season/scoring.ts';
import type { StandingRow } from '../../src/lib/server/season/types.ts';
import { DAY_MS } from '../../src/lib/server/season/types.ts';
import { CONFIG, DEN, SEASON, T0, fillerPlayers, player, race, tour } from './fixtures.ts';
import { RUNS, keysArb, permute, worldArb } from './worlds.ts';

const NOW = T0 + 45 * DAY_MS;

const project = (input: ProjectionInput) => {
	const res = liveProjection(input);
	if (!res.ok) throw new Error(res.errors.map((e) => e.message).join(', '));
	return res.value;
};
const official = (input: ProjectionInput) => {
	const { now: _now, ...rest } = input;
	const res = seasonStandings(rest);
	if (!res.ok) throw new Error('invalid');
	return res.value;
};

const worldWithNow = worldArb.map((w): ProjectionInput => ({ ...w, now: NOW }));
/** The tournaments an official run sees: finished and final (cancelled ones are inert). */
const settledOnly = (w: ProjectionInput): ProjectionInput => {
	const ids = new Set(
		w.tournaments
			.filter((t) => t.status === 'cancelled' || (t.status === 'finished' && t.finalized))
			.map((t) => t.id)
	);
	return {
		...w,
		tournaments: w.tournaments.filter((t) => ids.has(t.id)),
		results: w.results.filter((r) => ids.has(r.tournamentId))
	};
};

describe('liveProjection worked example', () => {
	const base: ProjectionInput = {
		config: CONFIG,
		season: SEASON,
		now: NOW,
		tournaments: [
			tour('done', { startsAt: T0 + DAY_MS }),
			tour('live', { startsAt: NOW - 3_600_000, status: 'started', finishedAt: null }),
			tour('unsynced', { startsAt: T0 + 20 * DAY_MS, finalized: false }),
			tour('later', { startsAt: NOW + DAY_MS, status: 'started', finishedAt: null }),
			tour('draft', { startsAt: NOW + 2 * DAY_MS, status: 'created', finishedAt: null })
		],
		results: [
			...race('done', ['a', 'b']),
			...race('live', ['b', 'a']),
			...race('unsynced', ['a']),
			...race('later', ['a']),
			...race('draft', ['a'])
		],
		participants: [...fillerPlayers(), player('a'), player('b')],
		exclusions: []
	};

	it('adds running and not-yet-final tournaments as provisional, keeping official points', () => {
		const p = project(base);
		expect(p.pointsDen).toBe(DEN);
		expect(p.provisionalTournamentIds).toEqual(['live', 'unsynced']);
		const a = p.rows.find((r) => r.userId === 'a');
		const b = p.rows.find((r) => r.userId === 'b');
		// done: a 25, b 18. live (current ranks): b 25, a 18. unsynced: a 25 (field 30, rank 1).
		expect(a).toMatchObject({
			officialPointsNum: 25 * 30_000,
			pointsIfEndedNowNum: (25 + 18 + 25) * 30_000,
			provisionalDeltaNum: (18 + 25) * 30_000
		});
		expect(b).toMatchObject({
			officialPointsNum: 18 * 30_000,
			pointsIfEndedNowNum: (18 + 25) * 30_000
		});
		expect(a?.breakdown.map((x) => [x.tournamentId, x.provisional])).toEqual([
			['done', false],
			['unsynced', true],
			['live', true]
		]);
		expect(p.official.rows.find((r) => r.userId === 'a')?.pointsNum).toBe(25 * 30_000);
		expect(p.official.tournaments.map((t) => t.tournamentId)).toEqual(['done']);
	});

	it('cannot be passed to the podium at the type level', () => {
		const p = project(base);
		// @ts-expect-error projected rows are not StandingRow: no `pointsNum`, never feed podium or finalise
		const rows: readonly StandingRow[] = p.rows;
		expect(
			podium(
				{ pointsDen: p.pointsDen, rows: [], excluded: [], tournaments: [] },
				CONFIG,
				SEASON
			).places
		).toEqual([]);
		expect(rows.length).toBe(p.rows.length);
	});

	it('returns typed errors for invalid input', () => {
		expect(liveProjection({ ...base, season: { startsAt: 1, endsAt: 1 } })).toMatchObject({
			ok: false
		});
		const unknown = liveProjection({
			...base,
			results: [
				...base.results,
				{ tournamentId: 'nope', userId: 'a', lichessRank: 1, played: true, rating: null }
			]
		});
		expect(unknown).toMatchObject({ ok: false });
	});
});

describe('liveProjection properties', () => {
	it('equals the official standings when nothing is provisional', () => {
		fc.assert(
			fc.property(worldWithNow, (w) => {
				const f = settledOnly(w);
				const p = project(f);
				const off = official(f);
				expect(p.official).toEqual(off);
				expect(
					p.rows.map((r) => [
						r.userId,
						r.rank,
						r.pointsIfEndedNowNum,
						r.officialPointsNum
					])
				).toEqual(off.rows.map((r) => [r.userId, r.rank, r.pointsNum, r.pointsNum]));
				expect(
					p.rows.every(
						(r) =>
							r.provisionalDeltaNum === 0 && r.breakdown.every((b) => !b.provisional)
					)
				).toBe(true);
			}),
			RUNS
		);
	});

	it('leaves the official standings identical with and without provisional tournaments', () => {
		fc.assert(
			fc.property(worldWithNow, (w) => {
				expect(project(w).official).toEqual(project(settledOnly(w)).official);
				// The plain official function agrees on points and order when running events are present.
				const plain = official(w);
				expect(plain.rows.map((r) => [r.userId, r.rank, r.pointsNum])).toEqual(
					project(w).official.rows.map((r) => [r.userId, r.rank, r.pointsNum])
				);
			}),
			RUNS
		);
	});

	it('is monotone in a player current rank in a provisional tournament', () => {
		fc.assert(
			fc.property(worldWithNow, fc.nat({ max: 5 }), fc.nat({ max: 40 }), (w, ti, pick) => {
				const live = project(w).provisionalTournamentIds;
				const tid = live[ti % Math.max(live.length, 1)];
				if (!tid) return;
				const mine = w.results
					.filter((r) => r.tournamentId === tid)
					.sort((a, b) => a.lichessRank - b.lichessRank);
				const idx = 1 + (pick % Math.max(mine.length - 1, 1));
				const mover = mine[idx];
				const ahead = mine[idx - 1];
				if (!mover || !ahead) return;
				// The mover swaps places with the player directly ahead of them.
				const improved = w.results.map((r) =>
					r === mover
						? { ...r, lichessRank: ahead.lichessRank }
						: r === ahead
							? { ...r, lichessRank: mover.lichessRank }
							: r
				);
				const before =
					project(w).rows.find((r) => r.userId === mover.userId)?.pointsIfEndedNowNum ??
					0;
				const after =
					project({ ...w, results: improved }).rows.find((r) => r.userId === mover.userId)
						?.pointsIfEndedNowNum ?? 0;
				expect(after).toBeGreaterThanOrEqual(before);
			}),
			RUNS
		);
	});

	it('is deterministic under shuffling and rows are distinct from official rows', () => {
		fc.assert(
			fc.property(worldWithNow, keysArb, keysArb, keysArb, (w, k1, k2, k3) => {
				const shuffled: ProjectionInput = {
					...w,
					tournaments: permute(w.tournaments, k1),
					results: permute(w.results, k2),
					participants: permute(w.participants, k3)
				};
				expect(project(shuffled)).toEqual(project(w));
				const row = project(w).rows[0];
				if (row) expect('pointsNum' in row).toBe(false);
			}),
			RUNS
		);
	});
});
