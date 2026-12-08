import type { RankedPlayer } from '#lib/server/portal/types.js';

// The cached `/api/live/standings` body, reduced to what the home page shows. Pure so the merge
// and the back-off are unit tested; the component only does the fetching and the animation.

export interface LiveBody {
	serverNow: number;
	pointsDen: number | null;
	season: { id: string; status: string } | null;
	official: {
		computedAt: number | null;
		rows: {
			rank: number;
			name: string;
			pointsNum: number;
			countedCount: number;
		}[];
	} | null;
	live: {
		computedAt: number;
		rows: {
			rank: number;
			name: string;
			officialRank: number | null;
			pointsIfEndedNowNum: number;
			provisionalDeltaNum: number;
			countedCount: number;
			provisional: boolean;
		}[];
	} | null;
	sync: { available: boolean; state: string; stale: boolean };
	age: { official: number | null; live: number | null; liveSource: number | null };
}

const isObject = (value: unknown): value is Record<string, unknown> =>
	typeof value === 'object' && value !== null;

/** True when `value` has the shape the poll needs; anything else is treated as a failed poll. */
export const isLiveBody = (value: unknown): value is LiveBody =>
	isObject(value) &&
	typeof value.serverNow === 'number' &&
	(value.official === null || isObject(value.official)) &&
	(value.live === null || isObject(value.live)) &&
	isObject(value.sync) &&
	isObject(value.age);

/** The rows to show: the live projection when there is one, else the official ranking. */
export function rowsFromBody(body: LiveBody): RankedPlayer[] {
	const den = body.pointsDen ?? 1;
	if (body.live) {
		return body.live.rows.map((row) => ({
			name: row.name,
			rank: row.rank,
			officialRank: row.officialRank,
			pointsNum: row.pointsIfEndedNowNum,
			points: row.pointsIfEndedNowNum / den,
			countedCount: row.countedCount,
			provisional: row.provisional,
			rankDelta: row.officialRank === null ? null : row.officialRank - row.rank
		}));
	}
	return (
		body.official?.rows.map((row) => ({
			name: row.name,
			rank: row.rank,
			officialRank: row.rank,
			pointsNum: row.pointsNum,
			points: row.pointsNum / den,
			countedCount: row.countedCount,
			provisional: false,
			rankDelta: null
		})) ?? []
	);
}

export const POLL_BASE_MS = 12_000;
export const POLL_MAX_MS = 120_000;

/** Each delay is spread by ±20 % so tabs opened together do not poll in lockstep. */
export const POLL_JITTER = 0.2;

/**
 * Delay before the next poll: the base interval, doubling with each failure up to a cap, then
 * spread by ±`POLL_JITTER`.
 */
export const pollDelay = (
	failures: number,
	random: () => number = Math.random,
	base = POLL_BASE_MS,
	max = POLL_MAX_MS
): number =>
	Math.round(
		Math.min(max, base * 2 ** Math.max(0, Math.min(failures, 10))) *
			(1 - POLL_JITTER + 2 * POLL_JITTER * random())
	);

/** Rows whose rank moved compared with `before` (keyed by display name); rows new to the list are not marked. */
export function movedKeys(
	before: readonly { name: string; rank: number }[],
	after: readonly { name: string; rank: number }[]
): Set<string> {
	const was = new Map(before.map((row) => [row.name, row.rank]));
	const moved = new Set<string>();
	for (const row of after) {
		const rank = was.get(row.name);
		if (rank !== undefined && rank !== row.rank) moved.add(row.name);
	}
	return moved;
}
