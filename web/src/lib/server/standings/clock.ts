import { and, eq, inArray, sql } from 'drizzle-orm';
import type { Db } from '../db/connection.ts';
import { season } from '../db/schema.ts';
import { logger } from '../http/logger.ts';
import { applyTransition, nextTransition, type Transition } from '../season/index.ts';
import type { JobDefinition } from '../sync/types.ts';
import { audit } from './audit.ts';
import { lifecycleFacts, loadTournaments, seasonConfig, type SeasonRow } from './loader.ts';
import { enqueueSeasonPurge } from './purge.ts';
import { recomputeSeason } from './recompute.ts';

export const CLOCK_ACTOR = 'system:season_clock';
/** One tick per second; deadlines are persisted columns compared with `now`, never timers (D-20). */
export const SEASON_CLOCK_CADENCE_MS = 1000;

/** The compare-and-set `UPDATE season SET status = to WHERE status = from`; false when it lost the race. */
function applyOne(db: Db, row: SeasonRow, t: Transition, now: number): boolean {
	return db.transaction((tx) => {
		const updated = tx
			.update(season)
			.set({
				status: t.to,
				...(t.set.frozenAt !== undefined
					? { frozenAt: sql`coalesce(${season.frozenAt}, ${t.set.frozenAt})` }
					: {}),
				...(t.set.reviewEndsAt !== undefined ? { reviewEndsAt: t.set.reviewEndsAt } : {})
			})
			.where(and(eq(season.id, row.id), eq(season.status, t.from)))
			.run();
		if (updated.changes !== 1) return false;
		audit(tx, {
			at: now,
			actor: CLOCK_ACTOR,
			action: 'season.transition',
			target: row.id,
			payload: { from: t.from, to: t.to, ...t.set }
		});
		enqueueSeasonPurge(tx, `cf_purge:season:${row.id}:${t.to}`, now);
		// The official standings are frozen with the season: the table the review starts from.
		if (t.to === 'review') recomputeSeason(tx, row.id, now, CLOCK_ACTOR);
		return true;
	});
}

/**
 * Applies every automatic transition due at `now`, one step at a time and in order, so a season
 * overdue after downtime replays `scheduled -> live -> closing -> review` without skipping. Replaying
 * what is already applied does nothing. Returns the number of transitions applied.
 */
export function applyDueTransitions(db: Db, now: number): number {
	const open = db
		.select()
		.from(season)
		.where(inArray(season.status, ['scheduled', 'live', 'closing']))
		.all();
	let applied = 0;
	for (const first of open) {
		let row: SeasonRow | undefined = first;
		while (row) {
			// Cheap deadline checks first: only a closing season needs the tournaments loaded.
			if (row.status === 'scheduled' && now < row.startsAt) break;
			if (row.status !== 'scheduled' && now < row.endsAt) break;
			const config = seasonConfig(row);
			const facts = row.status === 'closing' ? loadTournaments(db, row).facts : [];
			const transition = nextTransition(
				row.status as Transition['from'],
				lifecycleFacts(row, config, facts, null),
				now
			);
			if (!transition) break;
			const check = applyTransition(row.status as Transition['from'], transition);
			if (!check.ok || !check.applied) break;
			if (!applyOne(db, row, transition, now)) break;
			applied++;
			logger.info(
				{ season: row.id, from: transition.from, to: transition.to },
				'season transition'
			);
			row = db.select().from(season).where(eq(season.id, row.id)).get();
		}
	}
	return applied;
}

export const seasonClockJob: JobDefinition = {
	name: 'season_clock',
	cadenceMs: SEASON_CLOCK_CADENCE_MS,
	onDemand: true,
	maxBackoffMs: 30_000,
	run({ db, now }) {
		const applied = applyDueTransitions(db, now());
		return Promise.resolve(applied === 0 ? { items: 0, skipped: true } : { items: applied });
	}
};
