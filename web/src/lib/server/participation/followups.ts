import { and, eq, inArray } from 'drizzle-orm';
import type { Db } from '../db/connection.ts';
import { userActor } from '../db/ids.ts';
import { auditLog, flagReport, seasonStanding, user } from '../db/schema.ts';
import { audit } from '../standings/audit.ts';
import { loadSeason } from '../standings/loader.ts';
import { podiumKey, scoreLoaded, seasonPodium } from '../standings/recompute.ts';
import { reinstateParticipant, type ReinstateOutcome } from '../standings/service.ts';
import { getJson } from '../sync/state.ts';
import type { AppealFollowUp } from './appeals.ts';

// The effect of an accepted appeal, which the caller drives after the decision. The decision
// itself is already committed (and audited) by `decideAppeal`; this runs after.

/** Reason stored on a participant reinstated because their appeal was accepted. */
export const APPEAL_ACCEPTED_REASON = 'appeal accepted';
/** `flag_report.status` of a report an admin closed as a false positive. */
export const FALSE_POSITIVE = 'false_positive';

export interface PodiumSummary {
	places: { place: number; userId: number }[];
	ties: { place: number; userIds: number[] }[];
}

export interface StandingSnapshot {
	rank: number;
	points: number;
}

export type AppealFollowUpResult =
	| {
			type: 'reinstate_participant';
			ok: true;
			changed: boolean;
			/** The account is disabled: scoring keeps excluding the player. */
			accountDisabled: boolean;
	  }
	| {
			type: 'reinstate_participant';
			ok: false;
			error: Extract<ReinstateOutcome, { ok: false }>['error'];
	  }
	| {
			type: 'review_standing';
			ok: true;
			/** Nothing is applied: the podium last recorded versus one recomputed from the mirror now. */
			podium: { before: PodiumSummary | null; after: PodiumSummary; changed: boolean };
			standing: { before: StandingSnapshot | null; after: StandingSnapshot | null };
	  }
	| { type: 'review_standing'; ok: false; error: 'unknown_season' | 'invalid_input' }
	| {
			type: 'clear_flag';
			ok: true;
			closedReports: number;
			/** A disabled account stays excluded: closing reports does not enable it. */
			accountDisabled: boolean;
	  }
	| { type: AppealFollowUp['type']; ok: false; error: 'already_applied' };

const isDisabled = (db: Db, userId: number): boolean =>
	db.select({ disabled: user.disabled }).from(user).where(eq(user.id, userId)).get()?.disabled ===
	true;

const standingOf = (db: Db, seasonId: string, userId: number): StandingSnapshot | null => {
	const row = db
		.select({ rank: seasonStanding.rank, points: seasonStanding.points })
		.from(seasonStanding)
		.where(and(eq(seasonStanding.seasonId, seasonId), eq(seasonStanding.userId, userId)))
		.get();
	return row ?? null;
};

/**
 * Applies the follow-up of an accepted appeal (`decideAppeal` returned it):
 * - `reinstate_participant`: `dq`/`removed` -> `active` with a reason, audited, standings recomputed and
 *   the cache purge queued (standings service).
 * - `review_standing`: applies nothing; returns the before/after podium and the player's standing.
 * - `clear_flag`: closes the player's open `flag_report` rows as false positives. A disabled
 *   account is never enabled here: the user row is untouched and scoring keeps excluding the
 *   account, which the result states.
 */
function applyFollowUp(
	db: Db,
	followUp: AppealFollowUp,
	actor: string,
	now: number
): AppealFollowUpResult {
	const { seasonId, userId } = followUp;
	if (followUp.type === 'reinstate_participant') {
		const outcome = reinstateParticipant(
			db,
			seasonId,
			userId,
			APPEAL_ACCEPTED_REASON,
			actor,
			now
		);
		if (!outcome.ok) return { type: followUp.type, ok: false, error: outcome.error };
		return {
			type: followUp.type,
			ok: true,
			changed: outcome.changed,
			accountDisabled: isDisabled(db, userId)
		};
	}
	if (followUp.type === 'review_standing') {
		const loaded = loadSeason(db, seasonId);
		if (!loaded) return { type: followUp.type, ok: false, error: 'unknown_season' };
		const scored = scoreLoaded(loaded);
		if (!scored.ok) return { type: followUp.type, ok: false, error: 'invalid_input' };
		const podium = seasonPodium(db, loaded, scored.value);
		const after: PodiumSummary = {
			places: podium.places.map((p) => ({ place: p.place, userId: p.userId })),
			ties: podium.ties.map((t) => ({ place: t.sharedPlace, userIds: [...t.userIds] }))
		};
		const before = getJson<PodiumSummary>(db, podiumKey(seasonId)) ?? null;
		const mine = scored.value.rows.find((r) => r.userId === userId);
		return {
			type: followUp.type,
			ok: true,
			podium: {
				before,
				after,
				changed: before !== null && JSON.stringify(before) !== JSON.stringify(after)
			},
			standing: {
				before: standingOf(db, seasonId, userId),
				after: mine
					? { rank: mine.rank, points: mine.pointsNum / scored.value.pointsDen }
					: null
			}
		};
	}
	const accountDisabled = isDisabled(db, userId);
	const closed = db.transaction((tx) => {
		const open = tx
			.select({ id: flagReport.id })
			.from(flagReport)
			.where(
				and(
					eq(flagReport.seasonId, seasonId),
					eq(flagReport.userId, userId),
					eq(flagReport.status, 'open')
				)
			)
			.all()
			.map((r) => r.id);
		if (open.length === 0) return 0;
		const done = tx
			.update(flagReport)
			.set({ status: FALSE_POSITIVE })
			.where(and(inArray(flagReport.id, open), eq(flagReport.status, 'open')))
			.run();
		audit(tx, {
			at: now,
			actor,
			action: 'flag.clear',
			target: userActor(userId),
			payload: { seasonId, reportIds: open, accountDisabled }
		});
		return done.changes;
	});
	return {
		type: followUp.type,
		ok: true,
		closedReports: closed,
		accountDisabled
	};
}

/** `audit_log.action` of the marker that says an accepted appeal's follow-up was applied. */
export const APPEAL_FOLLOW_UP_ACTION = 'appeal.follow_up';

class FollowUpFailed extends Error {
	constructor(readonly result: AppealFollowUpResult) {
		super('the follow-up could not be applied');
	}
}

/**
 * Applies an accepted appeal's follow-up exactly once. The marker (`appeal.follow_up`, target the
 * appeal) is written in the SAME transaction as the change and only if no marker exists yet, so a
 * double submit or two admins at once apply it once, and a change that fails leaves no marker.
 */
export function applyAppealFollowUp(
	db: Db,
	followUp: AppealFollowUp,
	actor: string,
	now: number = Date.now(),
	appealId?: string
): AppealFollowUpResult {
	if (appealId === undefined) return applyFollowUp(db, followUp, actor, now);
	try {
		return db.transaction((tx) => {
			const done = tx
				.select({ seq: auditLog.seq })
				.from(auditLog)
				.where(
					and(eq(auditLog.action, APPEAL_FOLLOW_UP_ACTION), eq(auditLog.target, appealId))
				)
				.get();
			if (done) return { type: followUp.type, ok: false, error: 'already_applied' } as const;
			audit(tx, {
				at: now,
				actor,
				action: APPEAL_FOLLOW_UP_ACTION,
				target: appealId,
				payload: {
					seasonId: followUp.seasonId,
					userId: followUp.userId,
					type: followUp.type
				}
			});
			// the transaction object does everything a database does here (nested ones are savepoints)
			const result = applyFollowUp(tx as unknown as Db, followUp, actor, now);
			if (!result.ok) throw new FollowUpFailed(result);
			return result;
		});
	} catch (error) {
		if (error instanceof FollowUpFailed) return error.result;
		throw error;
	}
}
