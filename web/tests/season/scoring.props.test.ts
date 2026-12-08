import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { podium } from '../../src/lib/server/season/eligibility.ts';
import type { ScoringInput } from '../../src/lib/server/season/scoring.ts';
import type { ParticipantInput } from '../../src/lib/server/season/types.ts';
import { SEASON } from './fixtures.ts';
import {
	MAX_USERS,
	PROP_CONFIG,
	RUNS,
	keysArb,
	permute,
	pointsByUser,
	run,
	worldArb
} from './worlds.ts';

describe('season standings properties', () => {
	it('shuffling any input array never changes the standings', () => {
		fc.assert(
			fc.property(worldArb, keysArb, keysArb, keysArb, keysArb, (w, k1, k2, k3, k4) => {
				const shuffled: ScoringInput = {
					...w,
					tournaments: permute(w.tournaments, k1),
					results: permute(w.results, k2),
					participants: permute(w.participants, k3),
					exclusions: permute(w.exclusions, k4)
				};
				expect(run(shuffled)).toEqual(run(w));
			}),
			RUNS
		);
	});

	it('is deterministic', () => {
		fc.assert(
			fc.property(worldArb, (w) => {
				expect(JSON.stringify(run(w))).toBe(JSON.stringify(run(w)));
			}),
			RUNS
		);
	});

	it('excluding a user never lowers anyone else', () => {
		fc.assert(
			fc.property(worldArb, fc.nat({ max: MAX_USERS - 1 }), (w, idx) => {
				const victim = w.participants[idx % w.participants.length];
				if (!victim) return;
				const before = pointsByUser(run(w));
				const after = pointsByUser(
					run({
						...w,
						exclusions: [...w.exclusions, { userId: victim.userId, reason: 'dq' }]
					})
				);
				for (const [userId, points] of after) {
					expect(points).toBeGreaterThanOrEqual(before.get(userId) ?? 0);
				}
			}),
			RUNS
		);
	});

	it('removing or disqualifying a participant never lowers anyone else', () => {
		fc.assert(
			fc.property(
				worldArb,
				fc.nat({ max: MAX_USERS - 1 }),
				fc.constantFrom('removed', 'dq'),
				(w, idx, status) => {
					const victim = w.participants[idx % w.participants.length];
					if (!victim) return;
					const changed: ParticipantInput[] = w.participants.map((p) =>
						p.userId === victim.userId ? { ...p, status } : p
					);
					const before = pointsByUser(run(w));
					const after = pointsByUser(run({ ...w, participants: changed }));
					for (const [userId, points] of after) {
						if (userId === victim.userId) continue;
						expect(points).toBeGreaterThanOrEqual(before.get(userId) ?? 0);
					}
				}
			),
			RUNS
		);
	});

	it('adding a finalized tournament never lowers anyone', () => {
		fc.assert(
			fc.property(worldArb, (w) => {
				const last = w.tournaments[w.tournaments.length - 1];
				if (!last) return;
				const fewer: ScoringInput = {
					...w,
					tournaments: w.tournaments.filter((t) => t.id !== last.id),
					results: w.results.filter((r) => r.tournamentId !== last.id)
				};
				const before = pointsByUser(run(fewer));
				const after = pointsByUser(run(w));
				for (const [userId, points] of before) {
					expect(after.get(userId) ?? 0).toBeGreaterThanOrEqual(points);
				}
			}),
			RUNS
		);
	});

	it('never counts more than best-N, nor more than the weekly cap in a week', () => {
		fc.assert(
			fc.property(worldArb, (w) => {
				for (const r of run(w).rows) {
					const counted = r.breakdown.filter((b) => b.counted);
					expect(counted.length).toBeLessThanOrEqual(PROP_CONFIG.bestN);
					expect(r.countedCount).toBe(counted.length);
					const perWeek = new Map<string, number>();
					for (const b of counted) {
						const label = weekLabel(b.startsAt, PROP_CONFIG.weekOffsetMs);
						perWeek.set(label, (perWeek.get(label) ?? 0) + 1);
					}
					for (const n of perWeek.values())
						expect(n).toBeLessThanOrEqual(PROP_CONFIG.weeklyCap);
				}
			}),
			RUNS
		);
	});

	it('has at most three distinct podium users, never also listed as tied', () => {
		fc.assert(
			fc.property(worldArb, fc.boolean(), (w, resolve) => {
				const s = run(w);
				const p = podium(
					s,
					PROP_CONFIG,
					SEASON,
					resolve ? { playoff: (ids) => ids.map((id) => [id]) } : {}
				);
				const placed = p.places.map((x) => x.userId);
				expect(new Set(placed).size).toBe(placed.length);
				expect(placed.length).toBeLessThanOrEqual(3);
				const tied = p.ties.flatMap((t) => t.userIds);
				expect(new Set([...placed, ...tied]).size).toBe(placed.length + tied.length);
				expect(p.needsPlayoff).toBe(p.ties.length > 0);
			}),
			RUNS
		);
	});

	it('equals an independent naive recomputation written from the spec text', () => {
		fc.assert(
			fc.property(worldArb, (w) => expectNaiveEqual(w)),
			{ numRuns: 400 }
		);
	});
});

/** Week label = date of the Monday starting the week, counted in the shifted (ICT) calendar. */
function weekLabel(ms: number, offsetMs: number): string {
	const d = new Date(ms + offsetMs);
	const sinceMonday = (d.getUTCDay() + 6) % 7;
	return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - sinceMonday))
		.toISOString()
		.slice(0, 10);
}

/** Exact rational numbers on bigint, so the oracle shares no arithmetic with the implementation. */
interface Frac {
	n: bigint;
	d: bigint;
}
const frac = (n: number, d: number): Frac => ({ n: BigInt(n), d: BigInt(d) });
const plus = (a: Frac, b: Frac): Frac => ({ n: a.n * b.d + b.n * a.d, d: a.d * b.d });
const times = (a: Frac, b: Frac): Frac => ({ n: a.n * b.n, d: a.d * b.d });
const compareFrac = (a: Frac, b: Frac): number => {
	const l = a.n * b.d;
	const r = b.n * a.d;
	return l < r ? -1 : l > r ? 1 : 0;
};

/**
 * The spec, restated: (1) a tournament counts if portal-created, finished, final, finished by
 * ends_at + cap, started inside the season, in perf scope and with a field >= minField; (2) it
 * ranks the active, not excluded players with a game, in Lichess order; capped-bracket players
 * above the cap drop out, unknown ones keep a slot and earn 0; (3) points = table[rank] x
 * min(1, field / K) x weight; (4) per user: best N, at most weeklyCap per week; (5) order by
 * points, wins, podiums, average rank, user id.
 */
function expectNaiveEqual(w: ScoringInput): void {
	const cfg = w.config;
	const status = new Map(w.participants.map((p) => [p.userId, p.status]));
	const barred = new Set<string>(w.exclusions.map((e) => e.userId));
	for (const p of w.participants) {
		if (p.tosViolation || p.disabled || p.status === 'dq') barred.add(p.userId);
	}
	const capAt = w.season.endsAt + cfg.closingCapMs;

	interface Item {
		tid: string;
		startsAt: number;
		value: Frac;
		rank: number;
	}
	const items = new Map<string, Item[]>();
	for (const t of w.tournaments) {
		const mine = w.results.filter((r) => r.tournamentId === t.id);
		const accepted = mine.filter((r) => {
			const st = status.get(r.userId);
			return r.played && (st === 'active' || st === 'dq' || st === 'removed');
		}).length;
		const field = t.fieldOverride ?? accepted;
		const scores =
			t.createdByPortal &&
			t.status === 'finished' &&
			t.finalized &&
			t.finishedAt !== null &&
			t.finishedAt <= capAt &&
			t.startsAt >= w.season.startsAt &&
			t.startsAt < w.season.endsAt &&
			field >= cfg.minField;
		if (!scores) continue;
		const weight = frac(
			Math.round((t.kind === 'swiss' ? cfg.swissMultiplier : cfg.arenaWeight) * 1000),
			1000
		);
		const scale = frac(Math.min(field, cfg.fieldScaleK), cfg.fieldScaleK);
		const ranked = mine
			.filter((r) => status.get(r.userId) === 'active' && r.played && !barred.has(r.userId))
			.sort((a, b) => a.lichessRank - b.lichessRank);
		let slot = 0;
		for (const r of ranked) {
			const history = w.participants.find((p) => p.userId === r.userId)?.ratingHistory ?? [];
			let pending = false;
			if (t.bracketCap !== undefined) {
				const seen = history.filter(
					(h) => h.perf === t.perf && h.at >= w.season.startsAt && h.at <= t.startsAt
				);
				if (seen.length === 0) pending = true;
				else if (seen.some((h) => h.rating > (t.bracketCap ?? 0))) continue;
			}
			slot += 1;
			if (pending) continue;
			const base = cfg.pointsTable[slot - 1] ?? cfg.participationPoints;
			const value = times(times(frac(base, 1), scale), weight);
			const list = items.get(r.userId) ?? [];
			list.push({ tid: t.id, startsAt: t.startsAt, value, rank: slot });
			items.set(r.userId, list);
		}
	}

	interface Total {
		userId: string;
		value: Frac;
		firsts: number;
		podiums: number;
		rankSum: number;
		n: number;
	}
	const totals: Total[] = [];
	for (const p of w.participants) {
		if (p.status !== 'active' || barred.has(p.userId)) continue;
		const sorted = [...(items.get(p.userId) ?? [])].sort(
			(a, b) => compareFrac(b.value, a.value) || (a.tid < b.tid ? -1 : 1)
		);
		const perWeek = new Map<string, number>();
		const taken: Item[] = [];
		for (const it of sorted) {
			const label = weekLabel(it.startsAt, cfg.weekOffsetMs);
			if (taken.length >= cfg.bestN || (perWeek.get(label) ?? 0) >= cfg.weeklyCap) continue;
			perWeek.set(label, (perWeek.get(label) ?? 0) + 1);
			taken.push(it);
		}
		totals.push({
			userId: p.userId,
			value: taken.reduce((s, it) => plus(s, it.value), frac(0, 1)),
			firsts: taken.filter((it) => it.rank === 1).length,
			podiums: taken.filter((it) => it.rank <= 3).length,
			rankSum: taken.reduce((s, it) => s + it.rank, 0),
			n: taken.length
		});
	}
	totals.sort((a, b) => {
		const byValue = compareFrac(b.value, a.value);
		if (byValue !== 0) return byValue;
		if (a.firsts !== b.firsts) return b.firsts - a.firsts;
		if (a.podiums !== b.podiums) return b.podiums - a.podiums;
		// Lower average rank first; a user with nothing counted is last.
		const avg =
			a.n === 0 || b.n === 0
				? b.n - a.n
				: compareFrac(frac(a.rankSum, a.n), frac(b.rankSum, b.n));
		if (avg !== 0) return avg;
		return a.userId < b.userId ? -1 : 1;
	});

	const actual = run(w);
	expect(actual.rows.map((r) => r.userId)).toEqual(totals.map((t) => t.userId));
	const den = BigInt(actual.pointsDen);
	actual.rows.forEach((r, i) => {
		const t = totals[i];
		// pointsNum / den === value.n / value.d, compared by cross-multiplication.
		expect(BigInt(r.pointsNum) * (t?.value.d ?? 1n)).toBe((t?.value.n ?? 0n) * den);
		expect([r.firstPlaces, r.podiums, r.countedCount]).toEqual([t?.firsts, t?.podiums, t?.n]);
	});
}
