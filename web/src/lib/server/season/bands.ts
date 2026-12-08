import type {
	ParticipantStatus,
	RatingBand,
	SeasonConfig,
	StandingRow,
	Standings
} from './types.ts';

/** U1200, 1200-1599, 1600-1999, 2000+. */
export const DEFAULT_BANDS: readonly RatingBand[] = [
	{ key: 'U1200', min: 0, max: 1199 },
	{ key: '1200-1599', min: 1200, max: 1599 },
	{ key: '1600-1999', min: 1600, max: 1999 },
	{ key: '2000+', min: 2000, max: null }
];

const KEY_PATTERN = /^[A-Za-z0-9+<>_.-]{1,20}$/;
const MAX_BANDS = 12;

/** Problems of a band list (empty when valid): contiguous, ascending, from 0 up to an open top band. */
export function validateBands(bands: readonly RatingBand[]): string[] {
	const problems: string[] = [];
	if (!Array.isArray(bands) || bands.length === 0 || bands.length > MAX_BANDS) {
		return [`need 1 to ${MAX_BANDS} bands`];
	}
	const keys = new Set<string>();
	bands.forEach((band, i) => {
		if (typeof band?.key !== 'string' || !KEY_PATTERN.test(band.key)) problems.push(`key ${i}`);
		else if (keys.has(band.key)) problems.push(`duplicate key ${band.key}`);
		else keys.add(band.key);
		const last = i === bands.length - 1;
		if (!Number.isInteger(band?.min)) problems.push(`min ${i}`);
		else if (i === 0 ? band.min !== 0 : band.min !== (bands[i - 1]?.max ?? NaN) + 1) {
			problems.push(`min ${i} must continue the previous band`);
		}
		if (last ? band?.max !== null : !Number.isInteger(band?.max)) problems.push(`max ${i}`);
		else if (band.max !== null && band.max < band.min) problems.push(`max ${i} below min`);
	});
	return problems;
}

/**
 * The band of a peak rating: the highest band whose `min` is not above the (floored) rating, so a
 * rating below the first band still lands in it. Total and monotone; null only for a non-finite rating.
 */
export function assignBand(
	peakRating: number,
	bands: readonly RatingBand[] = DEFAULT_BANDS
): string | null {
	if (!Number.isFinite(peakRating) || bands.length === 0) return null;
	const rating = Math.floor(peakRating);
	let chosen = bands[0]!;
	for (const band of bands) if (band.min <= rating && band.min >= chosen.min) chosen = band;
	return chosen.key;
}

export interface BandParticipant {
	userId: string;
	band: string | null;
}

const byId = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/**
 * The official standings of one band: the same rows (same points and tie-break chain) of the
 * participants in that band, ranked again inside it. The overall standings are never touched.
 */
export function bandStandings(
	standings: Standings,
	participants: readonly BandParticipant[],
	band: string
): StandingRow[] {
	const inBand = new Set(participants.filter((p) => p.band === band).map((p) => p.userId));
	return standings.rows
		.filter((row) => inBand.has(row.userId))
		.sort((a, b) => a.rank - b.rank || byId(a.userId, b.userId))
		.map((row, i) => ({ ...row, rank: i + 1 }));
}

export interface MostImprovedInput {
	participants: readonly {
		userId: string;
		status: ParticipantStatus;
		ratingAtJoin: number | null;
	}[];
	/** Current rating in the season perf, by user id. */
	currentRatings: ReadonlyMap<string, number>;
	standings: Standings;
	config: Pick<SeasonConfig, 'minCountedTournaments'>;
}

export interface MostImprovedEntry {
	rank: number;
	userId: string;
	ratingAtJoin: number;
	currentRating: number;
	gain: number;
	countedCount: number;
}

/**
 * Rating gain since joining. Only active participants with a known start and current rating, at
 * least `minCountedTournaments` counted tournaments, a positive gain and no exclusion count; ties
 * go to the lower user id.
 */
export function mostImproved(input: MostImprovedInput): MostImprovedEntry[] {
	const counted = new Map(input.standings.rows.map((r) => [r.userId, r.countedCount]));
	const excluded = new Set(input.standings.excluded.map((e) => e.userId));
	const entries: Omit<MostImprovedEntry, 'rank'>[] = [];
	for (const p of input.participants) {
		const current = input.currentRatings.get(p.userId);
		const countedCount = counted.get(p.userId) ?? 0;
		if (
			p.status !== 'active' ||
			excluded.has(p.userId) ||
			p.ratingAtJoin === null ||
			current === undefined ||
			countedCount < input.config.minCountedTournaments
		) {
			continue;
		}
		const gain = current - p.ratingAtJoin;
		if (gain > 0) {
			entries.push({
				userId: p.userId,
				ratingAtJoin: p.ratingAtJoin,
				currentRating: current,
				gain,
				countedCount
			});
		}
	}
	entries.sort((a, b) => b.gain - a.gain || byId(a.userId, b.userId));
	return entries.map((e, i) => ({ ...e, rank: i + 1 }));
}
