import { eq, inArray } from 'drizzle-orm';
import type { Db } from '../db/connection.ts';
import { season, seasonLive } from '../db/schema.ts';
import { logger } from '../http/logger.ts';
import { yieldToLoop } from '../sync/mirror.ts';
import { RECOMPUTE_TOURNAMENT_PREFIX } from '../sync/jobs/tournamentFinalize.ts';
import { RECOMPUTE_FLAG_PREFIX } from '../sync/jobs/userProfiles.ts';
import { deleteState, getState, listState } from '../sync/state.ts';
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

interface RecomputeFlag {
	at: number;
	seasonId?: string | null;
}

const parseFlag = (value: string): RecomputeFlag => {
	try {
		const parsed = JSON.parse(value) as Partial<RecomputeFlag>;
		return { at: typeof parsed.at === 'number' ? parsed.at : 0, seasonId: parsed.seasonId };
	} catch {
		return { at: 0 };
	}
};

/**
 * Recomputes the official standings of the open seasons when `recompute:t:*` or `recompute:flag:*`
 * keys exist (or a final-results event fired), consuming the keys in the same transaction as the
 * rewrite. Debounced: a burst of re-syncs causes one recompute.
 */
export const standingsRecomputeJob: JobDefinition = {
	name: 'standings_recompute',
	cadenceMs: 5000,
	onDemand: true,
	maxBackoffMs: 60_000,
	async run({ db, now }) {
		ensureSubscribed();
		const at = now();
		const keys = [
			...listState(db, RECOMPUTE_TOURNAMENT_PREFIX),
			...listState(db, RECOMPUTE_FLAG_PREFIX)
		].map((k) => ({ key: k.key, value: k.value, ...parseFlag(k.value) }));
		const times = keys.map((k) => k.at);
		if (officialDirty.firstAt !== null) times.push(officialDirty.firstAt);
		if (officialDirty.lastAt !== null) times.push(officialDirty.lastAt);
		if (times.length === 0) return { items: 0, skipped: true };
		if (
			at - Math.max(...times) < RECOMPUTE_DEBOUNCE_MS &&
			at - Math.min(...times) < RECOMPUTE_MAX_WAIT_MS
		) {
			return { items: 0, skipped: true };
		}
		await yieldToLoop();
		const open = openSeasons(db, ['live', 'closing', 'review']);
		// A flag without a season (a profile change) can touch any open season.
		const anySeason = keys.some((k) => !k.seasonId);
		for (const k of keys) if (k.seasonId) officialDirty.mark(k.seasonId, k.at);
		if (anySeason) officialDirty.mark(null, at);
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
		// Consumed keys go; one rewritten by a sync while this job yielded stays for the next round.
		// Keys and marks naming a season that is not open have nothing left to rewrite.
		db.transaction((tx) => {
			for (const { key, value } of keys)
				if (getState(tx, key) === value) deleteState(tx, key);
		});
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
