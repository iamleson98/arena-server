import { eq, inArray } from 'drizzle-orm';
import type { Db } from '../db/connection.ts';
import { season, seasonLive } from '../db/schema.ts';
import { logger } from '../http/logger.ts';
import { yieldToLoop } from '../sync/mirror.ts';
import type { JobDefinition } from '../sync/types.ts';
import { seasonClockJob } from './clock.ts';
import { ensureSubscribed, liveDirty, officialDirty } from './dirty.ts';
import { loadSeason } from './loader.ts';
import { persistIfCurrent, projectLive, scoreLoaded } from './recompute.ts';
import { storeLive } from './writer.ts';

/** Waits for a burst of results to settle, but never longer than the max wait. */
export const RECOMPUTE_DEBOUNCE_MS = 2000;
export const RECOMPUTE_MAX_WAIT_MS = 10_000;
/** The live projection is refreshed at most this often per season. */
export const LIVE_MIN_INTERVAL_MS = 10_000;

const openSeasons = (db: Db, statuses: string[]): string[] =>
	db
		.select({ id: season.id })
		.from(season)
		.where(inArray(season.status, statuses))
		.all()
		.map((s) => s.id);

/**
 * Recomputes the official standings of the open seasons after a final-results event. Debounced: a
 * burst of changes causes one recompute.
 */
export const standingsRecomputeJob: JobDefinition = {
	name: 'standings_recompute',
	cadenceMs: 5000,
	onDemand: true,
	maxBackoffMs: 60_000,
	async run({ db, now }) {
		ensureSubscribed();
		const at = now();
		const { firstAt, lastAt } = officialDirty;
		if (firstAt === null || lastAt === null) return { items: 0, skipped: true };
		if (at - lastAt < RECOMPUTE_DEBOUNCE_MS && at - firstAt < RECOMPUTE_MAX_WAIT_MS) {
			return { items: 0, skipped: true };
		}
		await yieldToLoop();
		const open = openSeasons(db, ['live', 'closing', 'review']);
		officialDirty.expand(open);
		let items = 0;
		for (const id of open.filter((s) => officialDirty.has(s))) {
			// Take the mark first: a change arriving while this job yields is recomputed next round.
			officialDirty.forget(id);
			// Load, score and write are separate short steps; only the write is one transaction.
			const loaded = loadSeason(db, id);
			await yieldToLoop();
			const result = loaded ? scoreLoaded(loaded) : undefined;
			await yieldToLoop();
			if (loaded && result?.ok) {
				const written = db.transaction((tx) =>
					persistIfCurrent(tx, loaded, result.value, at)
				);
				if (written === 'written') {
					items++;
					liveDirty.mark(id, at);
				} else {
					// something wrote the standings while this job yielded: compute again next round
					officialDirty.mark(id, at);
				}
			} else {
				logger.warn({ season: id }, 'recompute failed: unknown season or invalid input');
			}
			await yieldToLoop();
		}
		// Marks naming a season that is not open have nothing left to rewrite.
		for (const id of officialDirty.seasonIds())
			if (!open.includes(id)) officialDirty.forget(id);
		return { items };
	}
};

/** Refreshes `season_live` after live changes, at most once per `LIVE_MIN_INTERVAL_MS` per season. */
export const liveProjectionJob: JobDefinition = {
	name: 'live_projection',
	cadenceMs: 2000,
	onDemand: true,
	maxBackoffMs: 60_000,
	async run({ db, now }) {
		ensureSubscribed();
		if (!liveDirty.dirty) return { items: 0, skipped: true };
		const at = now();
		const live = openSeasons(db, ['live', 'closing']);
		liveDirty.expand(live);
		for (const id of liveDirty.seasonIds()) if (!live.includes(id)) liveDirty.forget(id);
		let items = 0;
		for (const id of live.filter((s) => liveDirty.has(s))) {
			const last = db
				.select({ at: seasonLive.computedAt })
				.from(seasonLive)
				.where(eq(seasonLive.seasonId, id))
				.get();
			if (last && at - last.at < LIVE_MIN_INTERVAL_MS) continue;
			liveDirty.forget(id);
			const loaded = loadSeason(db, id);
			await yieldToLoop();
			const payload = loaded ? projectLive(db, loaded, at) : null;
			await yieldToLoop();
			if (payload) {
				storeLive(db, payload);
				items++;
			}
		}
		return items === 0 ? { items: 0, skipped: true } : { items };
	}
};

export const STANDINGS_JOBS: readonly JobDefinition[] = [
	seasonClockJob,
	standingsRecomputeJob,
	liveProjectionJob
];
