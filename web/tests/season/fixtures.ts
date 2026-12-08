import { DEFAULT_SEASON_CONFIG } from '../../src/lib/server/season/config.ts';
import type {
	ParticipantInput,
	ResultInput,
	SeasonConfig,
	SeasonWindow,
	TournamentInput
} from '../../src/lib/server/season/types.ts';
import { DAY_MS, HOUR_MS } from '../../src/lib/server/season/types.ts';

/** Monday 2026-01-05 00:00 UTC. */
export const T0 = Date.UTC(2026, 0, 5);
export const SEASON: SeasonWindow = { startsAt: T0, endsAt: T0 + 84 * DAY_MS };
export const CONFIG: SeasonConfig = DEFAULT_SEASON_CONFIG;

export function tour(id: string, over: Partial<TournamentInput> = {}): TournamentInput {
	const startsAt = over.startsAt ?? T0 + DAY_MS;
	return {
		id,
		kind: 'arena',
		perf: 'blitz',
		startsAt,
		finishedAt: startsAt + 2 * HOUR_MS,
		status: 'finished',
		createdByPortal: true,
		finalized: true,
		...over
	};
}

export function player(userId: number, over: Partial<ParticipantInput> = {}): ParticipantInput {
	return {
		userId,
		status: 'active',
		joinedAt: T0,
		disabled: false,
		ratingHistory: [{ perf: 'blitz', at: T0, rating: 1500 }],
		...over
	};
}

/** Filler users 101..100+n: above the named test users (ids below 100). */
export const fillerIds = (n: number): number[] => Array.from({ length: n }, (_, i) => 101 + i);

/** Results where `first` take ranks 1.. and fillers complete the field to `total` players. */
export function race(tournamentId: string, first: readonly number[], total = 30): ResultInput[] {
	const order = [...first, ...fillerIds(60).filter((f) => !first.includes(f))].slice(0, total);
	return order.map((userId, i) => ({
		tournamentId,
		userId,
		lichessRank: i + 1,
		played: true,
		rating: 1500
	}));
}

export const fillerPlayers = (): ParticipantInput[] => fillerIds(60).map((id) => player(id));

/** Points denominator of the default config (K * 1000): a numerator divided by it is the points. */
export const DEN = CONFIG.fieldScaleK * 1000;
export const pts = (num: number): number => num / DEN;
