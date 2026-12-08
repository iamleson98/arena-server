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
			userId: string;
			username: string;
			title: string | null;
			pointsNum: number;
			countedCount: number;
		}[];
	} | null;
	live: {
		computedAt: number;
		rows: {
			rank: number;
			userId: string;
			username: string;
			title: string | null;
			officialRank: number | null;
			pointsIfEndedNowNum: number;
			provisionalDeltaNum: number;
			countedCount: number;
			provisional: boolean;
		}[];
	} | null;
	sync: { available: boolean; state: string; stale: boolean };
	age: { official: number | null; live: number | null; syncLag: number | null };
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
export function rowsFromBody(body: LiveBody, previous: readonly RankedPlayer[]): RankedPlayer[] {
	const den = body.pointsDen ?? 1;
	const bands = new Map(previous.map((row) => [row.userId, row.band]));
	if (body.live) {
		return body.live.rows.map((row) => ({
			userId: row.userId,
			username: row.username,
			title: row.title,
			rank: row.rank,
			officialRank: row.officialRank,
			pointsNum: row.pointsIfEndedNowNum,
			points: row.pointsIfEndedNowNum / den,
			countedCount: row.countedCount,
			band: bands.get(row.userId) ?? null,
			provisional: row.provisional,
			rankDelta: row.officialRank === null ? null : row.officialRank - row.rank
		}));
	}
	return (
		body.official?.rows.map((row) => ({
			userId: row.userId,
			username: row.username,
			title: row.title,
			rank: row.rank,
			officialRank: row.rank,
			pointsNum: row.pointsNum,
			points: row.pointsNum / den,
			countedCount: row.countedCount,
			band: bands.get(row.userId) ?? null,
			provisional: false,
			rankDelta: null
		})) ?? []
	);
}

export const POLL_BASE_MS = 12_000;
export const POLL_MAX_MS = 120_000;

/** Delay before the next poll: the base interval, doubling with each failure up to a cap. */
export const pollDelay = (failures: number, base = POLL_BASE_MS, max = POLL_MAX_MS): number =>
	Math.min(max, base * 2 ** Math.max(0, Math.min(failures, 10)));

/** Rows whose rank moved compared with `before` (keyed by user id); new rows count as moved. */
export function movedKeys(
	before: readonly { userId: string; rank: number }[],
	after: readonly { userId: string; rank: number }[]
): Set<string> {
	const was = new Map(before.map((row) => [row.userId, row.rank]));
	const moved = new Set<string>();
	for (const row of after) {
		const rank = was.get(row.userId);
		if (rank !== undefined && rank !== row.rank) moved.add(row.userId);
	}
	return moved;
}
