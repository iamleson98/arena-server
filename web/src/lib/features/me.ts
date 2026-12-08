// Pure parts of the signed-in player's client state.

export interface MeUser {
	lichessId: string;
	username: string;
	title: string | null;
}

export type Participation = 'unknown' | 'none' | 'pending' | 'active';

/** Reads the participation status out of whatever shape `/api/me/participation` answers. */
export function participationOf(body: unknown): Participation {
	if (typeof body !== 'object' || body === null) return 'none';
	const record = body as Record<string, unknown>;
	const direct =
		record.status ?? (record.participation as Record<string, unknown> | null)?.status;
	if (direct === 'active' || direct === 'pending') return direct;
	if (record.joined === true || record.participating === true) return 'active';
	return 'none';
}

export interface OwnStanding {
	rank: number;
	points: number;
	pointsNum: number;
	countedCount: number;
	band: string | null;
}

/** The player's own season rank and points, from the `player` block of `/api/me/participation`. */
export function standingOf(body: unknown): OwnStanding | null {
	const season = (body as { player?: { season?: Record<string, unknown> | null } } | null)?.player
		?.season;
	if (!season || typeof season.rank !== 'number' || typeof season.points !== 'number')
		return null;
	return {
		rank: season.rank,
		points: season.points,
		pointsNum: typeof season.pointsNum === 'number' ? season.pointsNum : 0,
		countedCount: typeof season.countedCount === 'number' ? season.countedCount : 0,
		band: typeof season.band === 'string' ? season.band : null
	};
}
