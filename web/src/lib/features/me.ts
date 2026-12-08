// Pure parts of the signed-in player's client state.

/** The signed-in player as the browser sees it: the public name, never the user id. */
export interface MeUser {
	displayName: string;
	/** A proven email address: needed before rated play. */
	emailVerified: boolean;
}

export type Participation = 'unknown' | 'none' | 'pending' | 'active';

const isUser = (value: unknown): value is MeUser =>
	typeof value === 'object' &&
	value !== null &&
	typeof (value as MeUser).displayName === 'string' &&
	typeof (value as MeUser).emailVerified === 'boolean';

/**
 * What one `/api/me` answer says about the signed-in player: `'keep'` on a 429 (a busy limiter is
 * not a sign-out: the previous user stays), else the user, or null for signed out or any failure.
 */
export function meFromResponse(status: number | null, body: unknown): MeUser | null | 'keep' {
	if (status === 429) return 'keep';
	if (status === null || status < 200 || status >= 300) return null;
	const user = (body as { user?: unknown } | null)?.user;
	return isUser(user) ? user : null;
}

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
