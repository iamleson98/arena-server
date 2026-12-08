import { and, eq, gt, inArray } from 'drizzle-orm';
import type { Db } from '../db/connection.ts';
import { auditLog, flagReport, seasonStanding, tournament, user } from '../db/schema.ts';
import { refreshAllowList, type ManageOutcome, type OrganizerContext } from '../organizer/index.ts';
import { audit } from '../standings/audit.ts';
import { loadSeason } from '../standings/loader.ts';
import { podiumKey, scoreLoaded, seasonPodium } from '../standings/recompute.ts';
import { reinstateParticipant, type ReinstateOutcome } from '../standings/service.ts';
import { getJson } from '../sync/state.ts';
import type { AppealFollowUp } from './appeals.ts';
import type { RemovalFollowUp } from './join.ts';

// The calls a participation decision leaves for the caller to drive: the organizer's Lichess
// calls after a removal, and the effect of an accepted appeal. The decisions themselves are
// already committed (and audited) by `removeParticipant` / `decideAppeal`; these run after.

/** Reason stored on a participant reinstated because their appeal was accepted. */
export const APPEAL_ACCEPTED_REASON = 'appeal accepted';
/** `flag_report.status` of a report an admin closed as a false positive. */
export const FALSE_POSITIVE = 'false_positive';

export interface AllowListRefresh {
	lichessId: string;
	outcome: ManageOutcome | { status: 'error'; message: string };
}

export interface RemovalFollowUpResult {
	refreshed: AllowListRefresh[];
}

/**
 * Refreshes the allow-list of every upcoming portal tournament a removal touched, through the
 * organizer (the request lane, intents and their own audit). One tournament failing (refused,
 * paused lane, Lichess error) never stops the others; the outcomes are audited in one entry. The
 * queued `kick_member` intent is driven by the organizer job and needs nothing here.
 */
export async function applyRemovalFollowUps(
	db: Db,
	organizerCtx: OrganizerContext,
	followUp: RemovalFollowUp,
	actor: string
): Promise<RemovalFollowUpResult> {
	const refreshed: AllowListRefresh[] = [];
	for (const lichessId of followUp.refreshAllowList) {
		try {
			refreshed.push({
				lichessId,
				outcome: await refreshAllowList(organizerCtx, lichessId, actor)
			});
		} catch (error) {
			refreshed.push({
				lichessId,
				outcome: {
					status: 'error',
					message: (error instanceof Error ? error.message : String(error)).slice(0, 200)
				}
			});
		}
	}
	audit(db, {
		at: organizerCtx.now(),
		actor,
		action: 'participation.allowlist_refresh',
		target: followUp.kickIntentId,
		payload: {
			kickIntentId: followUp.kickIntentId,
			tournaments: refreshed.map((r) => ({
				lichessId: r.lichessId,
				status: r.outcome.status
			}))
		}
	});
	return { refreshed };
}

export interface PodiumSummary {
	places: { place: number; userId: string }[];
	ties: { place: number; userIds: string[] }[];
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
			/** Upcoming portal tournaments whose allow-list must include the player again. */
			refreshAllowList: string[];
			/** Lichess still flags the account: scoring keeps excluding them (not ours to lift). */
			lichessFlagStays: boolean;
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
			lichessFlags: ('disabled' | 'tosViolation')[];
			/** A Lichess `tosViolation`/`disabled` flag is Lichess's decision and stays excluded. */
			lichessFlagStays: boolean;
	  }
	| { type: AppealFollowUp['type']; ok: false; error: 'already_applied' };

const lichessFlagsOf = (db: Db, userId: string): ('disabled' | 'tosViolation')[] => {
	const profile = db.select().from(user).where(eq(user.lichessId, userId)).get();
	return [
		...(profile?.disabled ? (['disabled'] as const) : []),
		...(profile?.tosViolation ? (['tosViolation'] as const) : [])
	];
};

function upcomingPortalTournaments(db: Db, seasonId: string, now: number): string[] {
	return db
		.select({ id: tournament.lichessId })
		.from(tournament)
		.where(
			and(
				eq(tournament.seasonId, seasonId),
				eq(tournament.createdByPortal, true),
				eq(tournament.status, 'created'),
				gt(tournament.startsAt, now)
			)
		)
		.all()
		.map((t) => t.id)
		.sort();
}

const standingOf = (db: Db, seasonId: string, userId: string): StandingSnapshot | null => {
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
 *   the cache purge queued (standings service). The caller refreshes the returned allow-lists.
 * - `review_standing`: applies nothing; returns the before/after podium and the player's standing.
 * - `clear_flag`: closes only OUR `flag_report` rows of the player as false positives. A Lichess
 *   `tosViolation`/`disabled` flag is Lichess's decision, never overridden here: the user row is
 *   untouched and scoring keeps excluding the account, which the result states.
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
			refreshAllowList: outcome.changed ? upcomingPortalTournaments(db, seasonId, now) : [],
			lichessFlagStays: lichessFlagsOf(db, userId).length > 0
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
	const lichessFlags = lichessFlagsOf(db, userId);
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
			target: userId,
			payload: {
				seasonId,
				reportIds: open,
				lichessFlags,
				lichessFlagStays: lichessFlags.length > 0
			}
		});
		return done.changes;
	});
	return {
		type: followUp.type,
		ok: true,
		closedReports: closed,
		lichessFlags,
		lichessFlagStays: lichessFlags.length > 0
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
 * Whatever has to reach Lichess afterwards (allow-lists) is the caller's job, after this commits.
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
