import fc from 'fast-check';
import { seasonStandings } from '../../src/lib/server/season/scoring.ts';
import type { ScoringInput } from '../../src/lib/server/season/scoring.ts';
import type {
	ParticipantInput,
	RatingPoint,
	ResultInput,
	SeasonConfig,
	Standings,
	TournamentInput
} from '../../src/lib/server/season/types.ts';
import { DAY_MS, HOUR_MS } from '../../src/lib/server/season/types.ts';
import { CONFIG, SEASON, T0 } from './fixtures.ts';

export const MAX_USERS = 12;
export const MAX_TOURNAMENTS = 6;
export const RUNS = { numRuns: 200 };

// Small field constants so generated tournaments actually score.
export const PROP_CONFIG: SeasonConfig = {
	...CONFIG,
	fieldScaleK: 6,
	minField: 3,
	bestN: 3,
	weeklyCap: 2,
	minCountedTournaments: 2
};

const flagArb = fc.constantFrom(false, false, false, false, true);

const sized = <T>(arb: fc.Arbitrary<T>) =>
	fc.array(arb, { minLength: MAX_USERS, maxLength: MAX_USERS });

/** Random official worlds: mixed statuses, finalized flags, closing-cap edges, brackets, histories. */
export const worldArb = fc
	.record({
		users: fc.array(
			fc.record({
				status: fc.constantFrom(
					'active',
					'active',
					'active',
					'active',
					'pending',
					'dq',
					'removed'
				),
				tos: flagArb,
				disabled: flagArb,
				history: fc.array(
					fc.record({
						day: fc.integer({ min: -3, max: 90 }),
						rating: fc.integer({ min: 1000, max: 2400 })
					}),
					{ maxLength: 3 }
				)
			}),
			{ minLength: 3, maxLength: MAX_USERS }
		),
		tournaments: fc.array(
			fc.record({
				kind: fc.constantFrom('arena', 'swiss'),
				// Part of the tournaments crowd into two weeks (weekly cap) and the season end (closing cap).
				day: fc.oneof(
					fc.integer({ min: -2, max: 90 }),
					fc.integer({ min: 10, max: 16 }),
					fc.integer({ min: 83, max: 83 })
				),
				hour: fc.integer({ min: 0, max: 23 }),
				length: fc.integer({ min: 1, max: 8 }),
				status: fc.constantFrom('finished', 'finished', 'finished', 'started', 'cancelled'),
				finalized: fc.constantFrom(true, true, true, false),
				portal: fc.constantFrom(true, true, true, false),
				cap: fc.option(fc.integer({ min: 1200, max: 2200 }), { nil: undefined }),
				override: fc.option(fc.integer({ min: 0, max: 20 }), { nil: undefined }),
				keys: sized(fc.integer({ min: 0, max: 1000 })),
				inField: sized(fc.constantFrom(true, true, true, false)),
				played: sized(fc.constantFrom(true, true, true, false))
			}),
			{ minLength: 1, maxLength: MAX_TOURNAMENTS }
		),
		exclude: fc.array(fc.nat({ max: MAX_USERS - 1 }), { maxLength: 2 })
	})
	.map((spec): ScoringInput => {
		const participants: ParticipantInput[] = spec.users.map((u, i) => ({
			userId: `u${String(i).padStart(2, '0')}`,
			status: u.status,
			joinedAt: T0 + i,
			tosViolation: u.tos,
			disabled: u.disabled,
			ratingHistory: u.history.map((h): RatingPoint => ({
				perf: 'blitz',
				at: T0 + h.day * DAY_MS,
				rating: h.rating
			}))
		}));
		const tournaments: TournamentInput[] = [];
		const results: ResultInput[] = [];
		spec.tournaments.forEach((t, ti) => {
			const id = `t${ti}`;
			const startsAt = T0 + t.day * DAY_MS + t.hour * HOUR_MS;
			tournaments.push({
				id,
				kind: t.kind,
				perf: 'blitz',
				startsAt,
				finishedAt: t.status === 'finished' ? startsAt + t.length * HOUR_MS : null,
				status: t.status,
				createdByPortal: t.portal,
				finalized: t.finalized,
				...(t.cap === undefined ? {} : { bracketCap: t.cap }),
				...(t.override === undefined ? {} : { fieldOverride: t.override })
			});
			participants
				.map((p, i) => ({ p, i }))
				.filter(({ i }) => t.inField[i])
				.sort((a, b) => (t.keys[a.i] ?? 0) - (t.keys[b.i] ?? 0) || a.i - b.i)
				.forEach(({ p, i }, rank) =>
					results.push({
						tournamentId: id,
						userId: p.userId,
						lichessRank: rank + 1,
						played: t.played[i] ?? true,
						rating: 1500
					})
				);
		});
		const exclusions = spec.exclude
			.map((i) => participants[i % participants.length])
			.filter((p): p is ParticipantInput => p !== undefined)
			.map((p) => ({ userId: p.userId, reason: 'owner' }));
		return {
			config: PROP_CONFIG,
			season: SEASON,
			tournaments,
			results,
			participants,
			exclusions
		};
	});

export const run = (input: ScoringInput): Standings => {
	const res = seasonStandings(input);
	if (!res.ok) throw new Error(res.errors.map((e) => e.message).join(', '));
	return res.value;
};

export const pointsByUser = (s: Standings): Map<string, number> =>
	new Map(s.rows.map((r) => [r.userId, r.pointsNum]));

export const permute = <T>(items: readonly T[], keys: readonly number[]): T[] =>
	items
		.map((item, i) => ({ item, k: keys[i % keys.length] ?? 0, i }))
		.sort((a, b) => a.k - b.k || a.i - b.i)
		.map((x) => x.item);

export const keysArb = fc.array(fc.integer(), { minLength: 1, maxLength: 80 });
