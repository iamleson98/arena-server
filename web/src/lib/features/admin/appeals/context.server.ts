import { and, eq, inArray } from 'drizzle-orm';
import type { Db } from '#lib/server/db/connection.js';
import {
	auditLog,
	flagReport,
	seasonParticipant,
	seasonStanding,
	user
} from '#lib/server/db/schema.js';
import { APPEAL_FOLLOW_UP_ACTION } from '#lib/server/participation/followups.js';
import type { AppealFollowUp, AppealListing } from '#lib/server/participation/index.js';
import { seasonStandings, type Podium } from '#lib/server/season/index.js';
import { loadSeason } from '#lib/server/standings/loader.js';
import { seasonPodium } from '#lib/server/standings/recompute.js';

export type FollowUpType = AppealFollowUp['type'];

export interface PodiumView {
	places: { place: number; userId: number; name: string }[];
	ties: { place: number; userIds: number[]; names: string[] }[];
}

/** The proposed follow-up and what it would do to the podium, before anything is applied. */
export interface FollowUpProposal {
	type: FollowUpType;
	/** The account is disabled: reported, never lifted by a follow-up. */
	accountDisabled: boolean;
	before: PodiumView | null;
	after: PodiumView | null;
	openReports: number;
}

export interface AppealContext extends AppealListing {
	participant: { status: string; reason: string | null } | null;
	standing: { rank: number; points: number } | null;
	/** An accepted appeal whose follow-up the admin has not confirmed yet. */
	proposal: FollowUpProposal | null;
	followUpDone: boolean;
}

const isDisabled = (db: Db, userId: number): boolean =>
	db.select({ disabled: user.disabled }).from(user).where(eq(user.id, userId)).get()?.disabled ===
	true;

/** The follow-up `decideAppeal` proposes for an accepted appeal, derived from the state now. */
export function expectedFollowUp(db: Db, seasonId: string, userId: number): FollowUpType {
	const part = db
		.select()
		.from(seasonParticipant)
		.where(and(eq(seasonParticipant.seasonId, seasonId), eq(seasonParticipant.userId, userId)))
		.get();
	if (part?.status === 'dq' || part?.status === 'removed') return 'reinstate_participant';
	const reports = db
		.select({ id: flagReport.id })
		.from(flagReport)
		.where(and(eq(flagReport.seasonId, seasonId), eq(flagReport.userId, userId)))
		.get();
	return isDisabled(db, userId) || reports ? 'clear_flag' : 'review_standing';
}

function viewOf(db: Db, p: Podium): PodiumView {
	const ids = [...p.places.map((x) => x.userId), ...p.ties.flatMap((t) => t.userIds)];
	const names = new Map(
		ids.length === 0
			? []
			: db
					.select({ id: user.id, name: user.displayName })
					.from(user)
					.where(inArray(user.id, ids))
					.all()
					.map((u) => [u.id, u.name])
	);
	const name = (id: number) => names.get(id) ?? '';
	return {
		places: p.places.map((x) => ({
			place: x.place,
			userId: x.userId,
			name: name(x.userId)
		})),
		ties: p.ties.map((t) => ({
			place: t.sharedPlace,
			userIds: [...t.userIds],
			names: t.userIds.map(name)
		}))
	};
}

/**
 * The podium from the mirror now, and the one with `userId` counted as active again (what a
 * reinstatement would produce). Read only: a simulation over the loaded inputs.
 */
export function podiumDiff(
	db: Db,
	seasonId: string,
	userId: number,
	reinstate: boolean
): { before: PodiumView; after: PodiumView } | null {
	const loaded = loadSeason(db, seasonId);
	if (!loaded) return null;
	const score = (input: typeof loaded.input) => {
		const result = seasonStandings(input);
		return result.ok ? seasonPodium(db, loaded, result.value) : null;
	};
	const before = score(loaded.input);
	const after = reinstate
		? score({
				...loaded.input,
				participants: loaded.input.participants.map((p) =>
					p.userId === userId ? { ...p, status: 'active' as const } : p
				)
			})
		: before;
	return before && after ? { before: viewOf(db, before), after: viewOf(db, after) } : null;
}

/** The appeals of a list with the context an admin decides on, and the pending follow-ups. */
export function appealContexts(db: Db, appeals: readonly AppealListing[]): AppealContext[] {
	const done = new Set(
		appeals.length === 0
			? []
			: db
					.select({ target: auditLog.target })
					.from(auditLog)
					.where(
						and(
							eq(auditLog.action, APPEAL_FOLLOW_UP_ACTION),
							inArray(
								auditLog.target,
								appeals.map((a) => a.id)
							)
						)
					)
					.all()
					.map((row) => row.target)
	);
	return appeals.map((a) => {
		const participant =
			db
				.select({ status: seasonParticipant.status, reason: seasonParticipant.reason })
				.from(seasonParticipant)
				.where(
					and(
						eq(seasonParticipant.seasonId, a.seasonId),
						eq(seasonParticipant.userId, a.userId)
					)
				)
				.get() ?? null;
		const standing =
			db
				.select({ rank: seasonStanding.rank, points: seasonStanding.points })
				.from(seasonStanding)
				.where(
					and(
						eq(seasonStanding.seasonId, a.seasonId),
						eq(seasonStanding.userId, a.userId)
					)
				)
				.get() ?? null;
		const pending = a.status === 'accepted' && !done.has(a.id);
		let proposal: FollowUpProposal | null = null;
		if (pending) {
			const type = expectedFollowUp(db, a.seasonId, a.userId);
			const diff = podiumDiff(db, a.seasonId, a.userId, type === 'reinstate_participant');
			proposal = {
				type,
				accountDisabled: isDisabled(db, a.userId),
				before: diff?.before ?? null,
				after: diff?.after ?? null,
				openReports: db
					.select({ id: flagReport.id })
					.from(flagReport)
					.where(
						and(
							eq(flagReport.seasonId, a.seasonId),
							eq(flagReport.userId, a.userId),
							eq(flagReport.status, 'open')
						)
					)
					.all().length
			};
		}
		return {
			...a,
			participant,
			standing,
			proposal,
			followUpDone: a.status === 'accepted' && !pending
		};
	});
}
