import { computeStandings } from './scoring.ts';
import type { ScoringInput } from './scoring.ts';
import type { BreakdownEntry, Result, Standings, TournamentInput } from './types.ts';

export interface ProjectionInput extends ScoringInput {
	/** Current time (UTC ms); a started tournament counts as running once `startsAt <= now`. */
	now: number;
}

export interface ProjectedBreakdownEntry extends BreakdownEntry {
	/** True for running tournaments and finished ones without final results, at their current rank. */
	provisional: boolean;
}

/**
 * A projected row. Deliberately has no `pointsNum` and is not a `StandingRow`, so it cannot be
 * handed to `podium` or to finalisation by mistake. Numerators share `LiveProjection.pointsDen`.
 */
export interface ProjectedStandingRow {
	/** Rank by `pointsIfEndedNowNum` with the usual tie-break chain. */
	rank: number;
	userId: string;
	officialRank: number | null;
	officialPointsNum: number;
	pointsIfEndedNowNum: number;
	/** `pointsIfEndedNowNum - officialPointsNum`. */
	provisionalDeltaNum: number;
	countedCount: number;
	firstPlaces: number;
	podiums: number;
	averageRank: number | null;
	breakdown: readonly ProjectedBreakdownEntry[];
}

export interface LiveProjection {
	pointsDen: number;
	/** Official standings from final results only; identical to `seasonStandings` on them. */
	official: Standings;
	rows: readonly ProjectedStandingRow[];
	/** Tournaments counted provisionally (running, or finished without final results). */
	provisionalTournamentIds: readonly string[];
}

/**
 * Official standings plus a projection that adds provisional tournaments (started and running, or
 * finished but not yet finalized) at their current rank with the same scoring rules. Tournaments
 * that are only created or not yet started are ignored. Official numbers never depend on
 * provisional tournaments. Never throws.
 */
export function liveProjection(input: ProjectionInput): Result<LiveProjection> {
	const ignored = new Set<string>();
	const provisional = new Set<string>();
	for (const t of input.tournaments) {
		if (t.status === 'created' || (t.status === 'started' && t.startsAt > input.now))
			ignored.add(t.id);
		else if (t.status === 'started' || (t.status === 'finished' && !t.finalized))
			provisional.add(t.id);
	}
	const visible = (t: TournamentInput) => !ignored.has(t.id);
	const results = input.results.filter((r) => !ignored.has(r.tournamentId));

	const official = computeStandings(
		{
			...input,
			tournaments: input.tournaments.filter((t) => visible(t) && !provisional.has(t.id)),
			results: results.filter((r) => !provisional.has(r.tournamentId))
		},
		new Set()
	);
	if (!official.ok) return official;
	const projected = computeStandings(
		{ ...input, tournaments: input.tournaments.filter(visible), results },
		provisional
	);
	if (!projected.ok) return projected;

	const officialByUser = new Map(official.value.rows.map((r) => [r.userId, r]));
	const rows = projected.value.rows.map((r): ProjectedStandingRow => {
		const base = officialByUser.get(r.userId);
		const officialPointsNum = base?.pointsNum ?? 0;
		return {
			rank: r.rank,
			userId: r.userId,
			officialRank: base?.rank ?? null,
			officialPointsNum,
			pointsIfEndedNowNum: r.pointsNum,
			provisionalDeltaNum: r.pointsNum - officialPointsNum,
			countedCount: r.countedCount,
			firstPlaces: r.firstPlaces,
			podiums: r.podiums,
			averageRank: r.averageRank,
			breakdown: r.breakdown.map((b) => ({
				...b,
				provisional: provisional.has(b.tournamentId)
			}))
		};
	});
	return {
		ok: true,
		value: {
			pointsDen: projected.value.pointsDen,
			official: official.value,
			rows,
			provisionalTournamentIds: [...provisional].sort()
		}
	};
}
