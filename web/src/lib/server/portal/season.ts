import type { Db } from '../db/connection.ts';
import { closingCapAt } from '../season/index.ts';
import { seasonConfig, type SeasonRow } from '../standings/loader.ts';
import { pickSeason, seasonSummary } from './common.ts';
import type { CountdownLabel, SeasonBanner } from './types.ts';

/** What the countdown runs to, by lifecycle state (DESIGN section 4). */
function countdownOf(row: SeasonRow): NonNullable<SeasonBanner['countdown']> {
	const label: Record<string, CountdownLabel> = {
		scheduled: 'starts_in',
		live: 'ends_in',
		closing: 'closing',
		review: 'results_in',
		final: 'final'
	};
	const target: Record<string, number | null> = {
		scheduled: row.startsAt,
		live: row.endsAt,
		// Tournaments that started in time may still finish until the closing cap.
		closing: closingCapAt(row, seasonConfig(row).closingCapMs),
		review: row.reviewEndsAt,
		final: null
	};
	return { label: label[row.status] ?? 'final', target: target[row.status] ?? null };
}

/** The season hero: window, lifecycle, progress and the countdown target. Reads one row. */
export function getSeasonBanner(db: Db, now: number, seasonId?: string): SeasonBanner {
	const row = pickSeason(db, seasonId);
	if (!row) return { serverNow: now, season: null, progress: 0, countdown: null };
	const progress = Math.min(1, Math.max(0, (now - row.startsAt) / (row.endsAt - row.startsAt)));
	return {
		serverNow: now,
		season: seasonSummary(row),
		progress,
		countdown: countdownOf(row)
	};
}
