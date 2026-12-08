import type { SeasonConfig, SeasonWindow } from './types.ts';
import { DAY_MS } from './types.ts';

/** Weights are validated onto this grid so points stay exact integers. */
export const PER_MILLE = 1000;

/** Last instant a season tournament may finish and still score. */
export const closingCapAt = (season: SeasonWindow, closingCapMs: number): number =>
	season.endsAt + closingCapMs;

/** The single closing-cap predicate shared by scoring and the lifecycle. */
export const finishedPastCap = (
	finishedAt: number | null,
	season: SeasonWindow,
	closingCapMs: number
): boolean => finishedAt !== null && finishedAt > closingCapAt(season, closingCapMs);

/** Monday-start week index of `ms + offsetMs` (epoch day 0 is a Thursday; the first Monday is day 4). */
export const weekIndex = (ms: number, offsetMs: number): number =>
	Math.floor((ms + offsetMs - 4 * DAY_MS) / (7 * DAY_MS));

/** Weight as an integer number of thousandths, or null when it is not on the per-mille grid. */
export function weightPerMille(weight: number): number | null {
	const scaled = weight * PER_MILLE;
	const rounded = Math.round(scaled);
	return Number.isFinite(scaled) && Math.abs(scaled - rounded) < 1e-9 ? rounded : null;
}

/** Denominator of every points numerator (`K * 1000`). */
export const pointsDenominator = (config: Pick<SeasonConfig, 'fieldScaleK'>): number =>
	config.fieldScaleK * PER_MILLE;

/** The only place numerators are divided: for display. */
export const displayPoints = (num: number, den: number): number => num / den;
