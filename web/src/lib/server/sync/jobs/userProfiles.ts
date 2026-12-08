import { and, eq, gt, gte, inArray, lte, ne } from 'drizzle-orm';
import {
	flagReport,
	ratingHistorySnapshot,
	season,
	seasonParticipant,
	seasonStanding,
	syncJob
} from '../../db/schema.ts';
import { USERS_BATCH_SIZE } from '../../lichess/client.ts';
import type { UserProfile } from '../../lichess/schemas.ts';
import type { Db } from '../../db/connection.ts';
import { prepared, yieldToLoop } from '../mirror.ts';
import { deleteState, listState, setJson, type Conn } from '../state.ts';
import type { JobContext, JobDefinition } from '../types.ts';

export const TOP_COHORT_SIZE = 30;
export const RECOMPUTE_FLAG_PREFIX = 'recompute:flag:';
export const flagRecomputeKey = (userId: string) => `${RECOMPUTE_FLAG_PREFIX}${userId}`;

type Cohort = 'participants' | 'top';

function participantIds(conn: Conn): string[] {
	return conn
		.selectDistinct({ userId: seasonParticipant.userId })
		.from(seasonParticipant)
		.innerJoin(season, eq(season.id, seasonParticipant.seasonId))
		.where(
			and(
				ne(season.status, 'final'),
				inArray(seasonParticipant.status, ['pending', 'active'])
			)
		)
		.all()
		.map((row) => row.userId);
}

/** The top 30 of every season in progress; they are what the podium depends on. */
function topIds(conn: Conn): string[] {
	return conn
		.selectDistinct({ userId: seasonStanding.userId })
		.from(seasonStanding)
		.innerJoin(season, eq(season.id, seasonStanding.seasonId))
		.where(
			and(
				inArray(season.status, ['live', 'closing', 'review']),
				lte(seasonStanding.rank, TOP_COHORT_SIZE)
			)
		)
		.all()
		.map((row) => row.userId);
}

export const PROFILE_RECHECK_PREFIX = 'recheck:profile:';
export const profileRecheckKey = (userId: string) => `${PROFILE_RECHECK_PREFIX}${userId}`;

/**
 * Asks for an immediate profile check of one user (the sign-in path, when it refused an
 * account): marks the user and makes the 15-minute job due now. The next profile sweep reads
 * the mark, so Lichess's flags reach `user`, `flag_report` and the recompute keys through
 * `applyProfiles` and nowhere else. Safe to call twice.
 */
export function requestProfileRecheck(conn: Conn, userId: string, now: number): void {
	setJson(conn, profileRecheckKey(userId), { at: now }, now);
	conn.update(syncJob)
		.set({ nextRunAt: now })
		.where(and(eq(syncJob.name, 'user_profiles_top'), gt(syncJob.nextRunAt, now)))
		.run();
}

const queuedRechecks = (conn: Conn): string[] =>
	listState(conn, PROFILE_RECHECK_PREFIX).map(({ key }) =>
		key.slice(PROFILE_RECHECK_PREFIX.length)
	);

/** Lichess perfs that are real rated games; puzzle, storm, racer and streak are not games. */
const GAME_PERFS = new Set([
	'ultrabullet',
	'bullet',
	'blitz',
	'rapid',
	'classical',
	'correspondence',
	'chess960',
	'crazyhouse',
	'antichess',
	'atomic',
	'horde',
	'kingofthehill',
	'racingkings',
	'threecheck'
]);
export const PEAK_WINDOW_MS = 90 * 86_400_000;
const perfKey = (name: string): string => name.replace(/[^a-z0-9]/gi, '').toLowerCase();
/** True for a perf that is a real rated game (not puzzle, storm, racer, streak). */
export const isGamePerf = (name: string): boolean => GAME_PERFS.has(perfKey(name));

/**
 * What `user.ratings` holds, in the conventions `participation/join.ts` reads:
 * - `<perf>`: the current rating of every perf Lichess reports (as before).
 * - `ratedGames`: the sum of `games` over the real game perfs; absent when Lichess sent no perfs.
 * - `peak90.<perf>`: a LOWER BOUND of the peak rating of the last 90 days, the highest of the
 *   current rating, the rating before the last `prog` games (`rating - prog`, the only trend the
 *   users response carries) and the `snapshotPeaks` (rating-history snapshots of seasons that
 *   began inside the window, see `recentSnapshotPeaks`). Unknown (key absent) for a provisional
 *   perf or one without a rating or games, so joining then falls back to the current rating and
 *   marks the band provisional. A rating dropped on purpose long ago stays invisible here: the
 *   full history is only fetched for rating-capped brackets.
 */
export function ratingsOf(
	profile: UserProfile,
	snapshotPeaks: ReadonlyMap<string, number> = new Map()
): Record<string, number> {
	const ratings: Record<string, number> = {};
	let ratedGames = 0;
	let anyGamePerf = false;
	for (const [perf, value] of Object.entries(profile.perfs ?? {})) {
		if (typeof value.rating === 'number') ratings[perf] = value.rating;
		const real = isGamePerf(perf);
		if (real && typeof value.games === 'number') {
			ratedGames += value.games;
			anyGamePerf = true;
		}
		if (
			real &&
			typeof value.rating === 'number' &&
			value.prov !== true &&
			(value.games ?? 0) > 0
		) {
			const trend = typeof value.prog === 'number' ? value.rating - value.prog : value.rating;
			ratings[`peak90.${perf}`] = Math.max(
				value.rating,
				trend,
				snapshotPeaks.get(perfKey(perf)) ?? 0
			);
		}
	}
	if (anyGamePerf) ratings.ratedGames = ratedGames;
	return ratings;
}

/** Peaks (by normalised perf) from rating-history snapshots whose whole window lies in the last 90 days. */
function recentSnapshotPeaks(
	db: Db,
	userIds: readonly string[],
	at: number
): Map<string, Map<string, number>> {
	const peaks = new Map<string, Map<string, number>>();
	if (userIds.length === 0) return peaks;
	const rows = db
		.select({
			userId: ratingHistorySnapshot.userId,
			perf: ratingHistorySnapshot.perf,
			peak: ratingHistorySnapshot.peakRating
		})
		.from(ratingHistorySnapshot)
		.innerJoin(season, eq(season.id, ratingHistorySnapshot.seasonId))
		.where(
			and(
				inArray(ratingHistorySnapshot.userId, [...userIds]),
				gte(season.startsAt, at - PEAK_WINDOW_MS)
			)
		)
		.all();
	for (const row of rows) {
		const byPerf = peaks.get(row.userId) ?? new Map<string, number>();
		byPerf.set(perfKey(row.perf), Math.max(byPerf.get(perfKey(row.perf)) ?? 0, row.peak));
		peaks.set(row.userId, byPerf);
	}
	return peaks;
}

/** Opens one admin-confirmation report per non-final season the user plays in (idempotent). */
function openFlagReports(db: Db, userId: string, flag: string, note: string, at: number): void {
	const seasons = db
		.select({ seasonId: seasonParticipant.seasonId })
		.from(seasonParticipant)
		.innerJoin(season, eq(season.id, seasonParticipant.seasonId))
		.where(and(eq(seasonParticipant.userId, userId), ne(season.status, 'final')))
		.all();
	// The participant stays in the season until an admin confirms (never removed silently).
	for (const { seasonId } of seasons) {
		db.insert(flagReport)
			.values({
				id: `sync:${seasonId}:${userId}:${flag}`,
				seasonId,
				userId,
				note,
				createdBy: 'sync',
				createdAt: at
			})
			.onConflictDoNothing()
			.run();
	}
}

/**
 * Applies one batch of profiles and the ids Lichess did not return, in one transaction (the caller
 * wraps it); returns the users that were newly flagged. A requested id that is missing from the
 * answer is a closed or erased account: it opens a report too.
 */
export function applyProfiles(
	db: Db,
	profiles: readonly UserProfile[],
	at: number,
	missing: readonly string[] = []
): string[] {
	const flagged: string[] = [];
	const find = prepared(
		db,
		'SELECT disabled, tos_violation AS tos, created_at_lichess AS created FROM user WHERE lichess_id = ?'
	);
	const update = prepared(
		db,
		`UPDATE user SET username = ?, title = ?, created_at_lichess = ?, disabled = ?, tos_violation = ?,
		  last_profile_sync_at = ?, ratings = ?, ratings_synced_at = ? WHERE lichess_id = ?`
	);
	const snapshotPeaks = recentSnapshotPeaks(
		db,
		profiles.map((p) => p.id.toLowerCase()),
		at
	);
	for (const profile of profiles) {
		const id = profile.id.toLowerCase();
		const existing = find.get(id) as
			{ disabled: number; tos: number; created: number | null } | undefined;
		if (!existing) continue; // only people we already know are mirrored
		const disabled = profile.disabled === true;
		const tosViolation = profile.tosViolation === true;
		update.run(
			profile.username,
			profile.title ?? null,
			profile.createdAt ?? existing.created,
			disabled ? 1 : 0,
			tosViolation ? 1 : 0,
			at,
			JSON.stringify(ratingsOf(profile, snapshotPeaks.get(id))),
			at,
			id
		);
		const newFlags = [
			...(disabled && !existing.disabled ? ['disabled'] : []),
			...(tosViolation && !existing.tos ? ['tosViolation'] : [])
		];
		if (newFlags.length === 0) continue;
		flagged.push(id);
		for (const flag of newFlags) {
			openFlagReports(
				db,
				id,
				flag,
				`Lichess flagged the account (${flag}); admin confirmation needed`,
				at
			);
		}
		setJson(db, flagRecomputeKey(id), { at, flags: newFlags }, at);
	}
	for (const id of missing) {
		openFlagReports(
			db,
			id,
			'missing',
			'Lichess did not return this account (closed or erased); admin confirmation needed',
			at
		);
		setJson(db, flagRecomputeKey(id), { at, flags: ['missing'] }, at);
	}
	return flagged;
}

async function sweep(context: JobContext, ids: readonly string[]) {
	const { db, client, signal, now } = context;
	let items = 0;
	let failedItems = 0;
	for (let i = 0; i < ids.length; i += USERS_BATCH_SIZE) {
		const batch = ids.slice(i, i + USERS_BATCH_SIZE);
		const { users, bad } = await client.users(batch, { priority: 'profiles', signal });
		const at = now();
		// With unparseable items we cannot tell a missing account from a bad line: no missing report.
		const returned = new Set(users.map((u) => u.id.toLowerCase()));
		const missing = bad === 0 ? batch.filter((id) => !returned.has(id)) : [];
		db.transaction(() => void applyProfiles(db, users, at, missing));
		items += users.length;
		failedItems += bad;
		await yieldToLoop();
	}
	return { items, failedItems };
}

function profilesJob(name: string, cadenceMs: number, cohort: Cohort): JobDefinition {
	return {
		name,
		cadenceMs,
		budgetMs: 15 * 60_000,
		onDemand: true,
		async run(context) {
			const queued = queuedRechecks(context.db);
			const cohortIds = cohort === 'top' ? topIds(context.db) : participantIds(context.db);
			const ids = [...new Set([...cohortIds, ...queued])];
			if (ids.length === 0) return { items: 0, skipped: true };
			const result = await sweep(context, ids);
			// marks are cleared only after a sweep that completed, so a failed run retries them
			for (const id of queued) deleteState(context.db, profileRecheckKey(id));
			return result;
		}
	};
}

/** Every season participant, every 6 hours. */
export const userProfilesJob = profilesJob('user_profiles', 6 * 3_600_000, 'participants');
/** The top 30 and finalists, every 15 minutes. */
export const userProfilesTopJob = profilesJob('user_profiles_top', 15 * 60_000, 'top');
