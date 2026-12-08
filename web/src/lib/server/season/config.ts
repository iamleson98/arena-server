import { DEFAULT_BANDS } from './bands.ts';
import type { SeasonConfig } from './types.ts';
import { DAY_MS, HOUR_MS } from './types.ts';

/** Owner-decision defaults (DECISIONS.md, "Season config"); a season row overrides them. */
export const DEFAULT_SEASON_CONFIG: SeasonConfig = {
	pointsTable: [25, 18, 15, 12, 10, 8, 6, 4, 2, 1],
	participationPoints: 1,
	bestN: 8,
	fieldScaleK: 30,
	minField: 8,
	swissMultiplier: 1.5,
	arenaWeight: 1,
	weeklyCap: 3,
	weekOffsetMs: 7 * HOUR_MS,
	minCountedTournaments: 4,
	finalMonthRequirement: { required: true, windowMs: 30 * DAY_MS },
	eligibility: { minAccountAgeMs: 14 * DAY_MS, minRatedGames: 20, requireRulesAccepted: true },
	perfScope: [],
	reviewHoldDays: 7,
	closingCapMs: 3 * HOUR_MS,
	registration: 'open',
	bands: DEFAULT_BANDS
};
