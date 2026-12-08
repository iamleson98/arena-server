import { and, eq, gt, isNull, ne, or, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { Db } from '../db/connection.ts';
import {
	season,
	seasonInvite,
	seasonParticipant,
	teamMember,
	tournament,
	user
} from '../db/schema.ts';
import { ulid } from '../organizer/ids.ts';
import { insertIntent } from '../organizer/store.ts';
import {
	DEFAULT_BANDS,
	HOUR_MS,
	assignBand,
	joinEligibility,
	type JoinDenyReason,
	type RatingBand,
	type SeasonState
} from '../season/index.ts';
import { effectiveConfig } from '../seasons/config.ts';
import { hashInviteCode } from '../seasons/invites.ts';
import { enqueueSeasonPurge } from '../standings/purge.ts';
import { audit } from '../standings/audit.ts';
import { recomputeSeason } from '../standings/recompute.ts';
import { requestProfileRecheck } from '../sync/jobs/userProfiles.ts';
import type { Conn } from '../sync/state.ts';
import { getCurrentRules, needsReacceptance } from './rules.ts';

// Participation: how a signed-in player enters a season and what their status means.
//
//   pending  waiting for an admin: `approval` and `invite_only` seasons (the season module's
//            `joinEligibility.initialStatus`).
//   active   approved by the portal: `open` seasons at once, others after `approveParticipant`.
//            The organizer accepts the Lichess team request ONLY for active participants
//            (organizer/requests.ts), so team membership follows approval, never the other way:
//            `inTeam` is reported to the player as a next step, it is not a status.
//   removed / dq  out; results stop counting, the player is kicked from the team.
//
// Eligibility is read from the mirror (`user`), never from Lichess. Conventions inside
// `user.ratings` (the profile sync writes them): `<perf>` current rating, `ratedGames` rated
// games played, `peak90.<perf>` peak of the last 90 days.

/** A mirrored profile older than this is not trusted for an eligibility decision. */
export const PROFILE_MAX_AGE_MS = 6 * HOUR_MS;

export const JoinInput = z.object({
	seasonId: z.string().min(1),
	userId: z.string().min(1).max(64),
	inviteCode: z.string().trim().min(1).max(128).optional(),
	acceptedRulesVersion: z.string().min(1).max(64).optional()
});
export type JoinInput = z.input<typeof JoinInput>;

export type JoinResult =
	| {
			ok: true;
			changed: boolean;
			status: 'pending' | 'active';
			band: string | null;
			/** The 90-day peak was unknown: the band came from the current rating. */
			bandProvisional: boolean;
	  }
	| {
			ok: false;
			error:
				| 'invalid_input'
				| 'unknown_season'
				| 'not_allowed'
				| 'profile_refresh_needed'
				| 'no_rules_published';
	  }
	| { ok: false; error: 'not_eligible'; reasons: readonly JoinDenyReason[] };

const number = (value: unknown): number | null =>
	typeof value === 'number' && Number.isFinite(value) ? Math.round(value) : null;

export interface RatingSnapshot {
	ratingAtJoin: number | null;
	/** Null when unknown (the band is then provisional). */
	ratingPeak90: number | null;
	band: string | null;
	bandProvisional: boolean;
}

/**
 * Rating at joining, 90-day peak and band from the mirrored ratings of the season's perfs. The
 * band uses the stronger of the peak and the current rating, so lowering a rating never lowers a
 * band; without a known peak it uses the current rating and is flagged provisional.
 */
export function ratingSnapshot(
	ratings: Record<string, unknown> | null,
	perfs: readonly string[],
	bands: readonly RatingBand[] = DEFAULT_BANDS
): RatingSnapshot {
	const best = (values: (number | null)[]): number | null => {
		const known = values.filter((v): v is number => v !== null);
		return known.length > 0 ? Math.max(...known) : null;
	};
	const current = best(perfs.map((perf) => number(ratings?.[perf])));
	const peak90 = best(perfs.map((perf) => number(ratings?.[`peak90.${perf}`])));
	const strongest = best([current, peak90]);
	return {
		ratingAtJoin: current,
		ratingPeak90: peak90,
		band: strongest === null ? (bands[0]?.key ?? null) : assignBand(strongest, bands),
		bandProvisional: peak90 === null
	};
}

const scopeOf = (cfg: { perfScope: readonly string[] }, perfs: readonly string[]) =>
	cfg.perfScope.length > 0 ? cfg.perfScope : perfs;

function recordJoin(
	tx: Conn,
	input: {
		seasonId: string;
		userId: string;
		status: 'pending' | 'active';
		version: string | null;
		inviteId: string | null;
		snapshot: RatingSnapshot;
	},
	now: number
): void {
	tx.insert(seasonParticipant)
		.values({
			seasonId: input.seasonId,
			userId: input.userId,
			joinedAt: now,
			status: input.status,
			rulesVersionAccepted: input.version,
			rulesAcceptedAt: input.version === null ? null : now,
			inviteId: input.inviteId,
			band: input.snapshot.band,
			ratingAtJoin: input.snapshot.ratingAtJoin,
			ratingPeak90: input.snapshot.ratingPeak90
		})
		.run();
	audit(tx, {
		at: now,
		actor: input.userId,
		action: 'participation.join',
		target: input.userId,
		payload: {
			seasonId: input.seasonId,
			status: input.status,
			band: input.snapshot.band,
			bandProvisional: input.snapshot.bandProvisional,
			rulesVersion: input.version,
			inviteId: input.inviteId
		}
	});
}

/**
 * A player joins a season. Everything (invite use, participant row, audit) is one transaction, so
 * a refusal leaves no trace except the profile re-check request. Joining twice is a no-op.
 * `now` must be the server clock.
 */
export function joinSeason(db: Db, input: JoinInput, now: number): JoinResult {
	const parsed = JoinInput.safeParse(input);
	if (!parsed.success) return { ok: false, error: 'invalid_input' };
	const { seasonId, userId, inviteCode, acceptedRulesVersion } = parsed.data;
	return db.transaction((tx): JoinResult => {
		const row = tx.select().from(season).where(eq(season.id, seasonId)).get();
		if (!row) return { ok: false, error: 'unknown_season' };
		const existing = tx
			.select()
			.from(seasonParticipant)
			.where(
				and(eq(seasonParticipant.seasonId, seasonId), eq(seasonParticipant.userId, userId))
			)
			.get();
		if (existing) {
			if (existing.status === 'pending' || existing.status === 'active') {
				return {
					ok: true,
					changed: false,
					status: existing.status,
					band: existing.band,
					bandProvisional: existing.band !== null && existing.ratingPeak90 === null
				};
			}
			return { ok: false, error: 'not_allowed' };
		}

		const profile = tx.select().from(user).where(eq(user.lichessId, userId)).get();
		if (
			!profile ||
			profile.lastProfileSyncAt === null ||
			now - profile.lastProfileSyncAt > PROFILE_MAX_AGE_MS
		) {
			requestProfileRecheck(tx, userId, now);
			return { ok: false, error: 'profile_refresh_needed' };
		}

		const cfg = effectiveConfig(row);
		const current = getCurrentRules(tx, now);
		if (cfg.eligibility.requireRulesAccepted && current === null) {
			return { ok: false, error: 'no_rules_published' };
		}
		const rulesAccepted = current !== null && acceptedRulesVersion === current.version;

		const codeHash = inviteCode === undefined ? null : hashInviteCode(inviteCode);
		const invite =
			cfg.registration === 'invite_only' && codeHash !== null
				? tx
						.select()
						.from(seasonInvite)
						.where(
							and(
								eq(seasonInvite.codeHash, codeHash),
								eq(seasonInvite.seasonId, seasonId)
							)
						)
						.get()
				: undefined;
		const ratings = profile.ratings;
		const decision = joinEligibility({
			config: cfg,
			seasonState: row.status as SeasonState,
			account: {
				createdAtLichess: profile.createdAtLichess,
				ratedGames: number(ratings?.ratedGames),
				disabled: profile.disabled,
				tosViolation: profile.tosViolation
			},
			rulesAccepted: cfg.eligibility.requireRulesAccepted ? rulesAccepted : true,
			invite: invite
				? {
						revoked: invite.revokedAt !== null,
						expiresAt: invite.expiresAt,
						maxUses: invite.maxUses,
						uses: invite.uses
					}
				: null,
			now
		});
		if (!decision.eligible)
			return { ok: false, error: 'not_eligible', reasons: decision.reasons };

		let inviteId: string | null = null;
		if (invite) {
			// Compare-and-set: two redemptions racing for the last seat cannot both win.
			const used = tx
				.update(seasonInvite)
				.set({ uses: sql`${seasonInvite.uses} + 1` })
				.where(
					and(
						eq(seasonInvite.id, invite.id),
						sql`${seasonInvite.uses} < COALESCE(${seasonInvite.maxUses}, ${seasonInvite.uses} + 1)`,
						isNull(seasonInvite.revokedAt),
						or(isNull(seasonInvite.expiresAt), gt(seasonInvite.expiresAt, now))
					)
				)
				.run();
			if (used.changes !== 1)
				return { ok: false, error: 'not_eligible', reasons: ['invite_exhausted'] };
			inviteId = invite.id;
		}
		const snapshot = ratingSnapshot(ratings, scopeOf(cfg, row.perfs), cfg.bands);
		recordJoin(
			tx,
			{
				seasonId,
				userId,
				status: decision.initialStatus,
				version: rulesAccepted && current ? current.version : null,
				inviteId,
				snapshot
			},
			now
		);
		return {
			ok: true,
			changed: true,
			status: decision.initialStatus,
			band: snapshot.band,
			bandProvisional: snapshot.bandProvisional
		};
	});
}

/** Follow-ups of a removal that need the organizer's Lichess calls (the caller drives them). */
export interface RemovalFollowUp {
	/** The queued `kick_member` intent, or null when the user is not in the team or plays elsewhere. */
	kickIntentId: string | null;
	/** Upcoming portal tournaments whose allow-list changed: pass each to the organizer's `refreshAllowList`. */
	refreshAllowList: string[];
}

function upcomingTournaments(conn: Conn, seasonId: string, now: number): string[] {
	return conn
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

/** Queues kicking a member from the team, unless they are not in it or still play in another season of it. */
function queueTeamExit(
	tx: Conn,
	row: { id: string; teamId: string },
	userId: string,
	actor: string,
	now: number
): string | null {
	const inTeam = tx
		.select({ userId: teamMember.userId })
		.from(teamMember)
		.where(
			and(
				eq(teamMember.teamId, row.teamId),
				eq(teamMember.userId, userId),
				isNull(teamMember.leftAt)
			)
		)
		.get();
	if (!inTeam) return null;
	const stillPlaying = tx
		.select({ seasonId: seasonParticipant.seasonId })
		.from(seasonParticipant)
		.innerJoin(season, eq(season.id, seasonParticipant.seasonId))
		.where(
			and(
				eq(season.teamId, row.teamId),
				ne(season.status, 'final'),
				eq(seasonParticipant.userId, userId),
				or(eq(seasonParticipant.status, 'pending'), eq(seasonParticipant.status, 'active'))
			)
		)
		.get();
	if (stillPlaying) return null;
	const { row: intent } = insertIntent(
		tx,
		{
			id: ulid(now),
			kind: 'kick_member',
			seasonId: row.id,
			dedupeKey: `${row.teamId}:${userId}:exit:${row.id}:${now}`,
			payload: { teamId: row.teamId, userId },
			createdBy: actor
		},
		now
	);
	return intent.id;
}

class RecomputeFailed extends Error {}

export type ExitResult =
	| { ok: true; changed: boolean; followUp: RemovalFollowUp }
	| {
			ok: false;
			error:
				| 'invalid_input'
				| 'unknown_season'
				| 'season_final'
				| 'not_participant'
				| 'already_dq'
				| 'use_disqualify'
				| 'recompute_failed';
	  };

const NO_FOLLOW_UP: RemovalFollowUp = { kickIntentId: null, refreshAllowList: [] };

/** Shared by `leaveSeason` and `removeParticipant`: status `removed` (CAS), audit, recompute, team exit. */
function exitSeason(
	db: Db,
	args: { seasonId: string; userId: string; reason: string; action: string; actor: string },
	now: number
): ExitResult {
	try {
		return db.transaction((tx): ExitResult => {
			const row = tx.select().from(season).where(eq(season.id, args.seasonId)).get();
			if (!row) return { ok: false, error: 'unknown_season' };
			if (row.status === 'final') return { ok: false, error: 'season_final' };
			// An admin does not drop somebody from frozen standings with a plain reason: that is a
			// disqualification (reason, fresh code, its own audit entry).
			if (row.frozenAt !== null && args.actor !== args.userId) {
				return { ok: false, error: 'use_disqualify' };
			}
			const where = and(
				eq(seasonParticipant.seasonId, args.seasonId),
				eq(seasonParticipant.userId, args.userId)
			);
			const part = tx.select().from(seasonParticipant).where(where).get();
			if (!part) return { ok: false, error: 'not_participant' };
			if (part.status === 'dq') return { ok: false, error: 'already_dq' };
			if (part.status === 'removed')
				return { ok: true, changed: false, followUp: NO_FOLLOW_UP };
			const done = tx
				.update(seasonParticipant)
				.set({ status: 'removed', reason: args.reason })
				.where(and(where, eq(seasonParticipant.status, part.status)))
				.run();
			if (done.changes !== 1) return { ok: true, changed: false, followUp: NO_FOLLOW_UP };
			const kickIntentId = queueTeamExit(tx, row, args.userId, args.actor, now);
			audit(tx, {
				at: now,
				actor: args.actor,
				action: args.action,
				target: args.userId,
				payload: {
					seasonId: args.seasonId,
					previousStatus: part.status,
					reason: args.reason,
					kickIntentId
				}
			});
			if (row.status !== 'scheduled') {
				const recomputed = recomputeSeason(tx, args.seasonId, now, args.actor);
				if (!recomputed.ok) throw new RecomputeFailed();
				enqueueSeasonPurge(tx, `cf_purge:exit:${args.seasonId}:${args.userId}:${now}`, now);
			}
			return {
				ok: true,
				changed: true,
				followUp: {
					kickIntentId,
					refreshAllowList: upcomingTournaments(tx, args.seasonId, now)
				}
			};
		});
	} catch (error) {
		if (error instanceof RecomputeFailed) return { ok: false, error: 'recompute_failed' };
		throw error;
	}
}

/** A player leaves a season (status `removed`, reason `left`); the team exit is queued. */
export function leaveSeason(
	db: Db,
	input: { seasonId: string; userId: string },
	now: number
): ExitResult {
	return exitSeason(
		db,
		{ ...input, reason: 'left', action: 'participation.leave', actor: input.userId },
		now
	);
}

const RemoveInput = z.object({
	seasonId: z.string().min(1),
	userId: z.string().min(1).max(64),
	reason: z.string().trim().min(1).max(500)
});

/**
 * Admin removal: status `removed` with a reason, a queued organizer `kick_member` intent (a
 * documented follow-up the organizer job drives) and the list of tournaments whose allow-list must
 * be refreshed. Disqualification is the standings service's job, not this one's.
 */
export function removeParticipant(
	db: Db,
	input: { seasonId: string; userId: string; reason: string },
	actor: string,
	now: number = Date.now()
): ExitResult {
	const parsed = RemoveInput.safeParse(input);
	if (!parsed.success) return { ok: false, error: 'invalid_input' };
	return exitSeason(db, { ...parsed.data, action: 'participation.remove', actor }, now);
}

export type ApproveResult =
	| { ok: true; changed: boolean; refreshAllowList: string[] }
	| {
			ok: false;
			error:
				| 'unknown_season'
				| 'season_final'
				| 'season_frozen'
				| 'not_participant'
				| 'not_pending'
				| 'recompute_failed';
	  };

/** Admin approval of a pending participant (CAS `pending` -> `active`); the allow-list must be refreshed. */
export function approveParticipant(
	db: Db,
	input: { seasonId: string; userId: string },
	actor: string,
	now: number = Date.now()
): ApproveResult {
	try {
		return approve(db, input, actor, now);
	} catch (error) {
		if (error instanceof RecomputeFailed) return { ok: false, error: 'recompute_failed' };
		throw error;
	}
}

function approve(
	db: Db,
	input: { seasonId: string; userId: string },
	actor: string,
	now: number
): ApproveResult {
	return db.transaction((tx): ApproveResult => {
		const row = tx.select().from(season).where(eq(season.id, input.seasonId)).get();
		if (!row) return { ok: false, error: 'unknown_season' };
		if (row.status === 'final') return { ok: false, error: 'season_final' };
		// once the standings are frozen for review nobody enters them by a side door
		if (row.frozenAt !== null) return { ok: false, error: 'season_frozen' };
		const where = and(
			eq(seasonParticipant.seasonId, input.seasonId),
			eq(seasonParticipant.userId, input.userId)
		);
		const part = tx.select().from(seasonParticipant).where(where).get();
		if (!part) return { ok: false, error: 'not_participant' };
		if (part.status === 'active') return { ok: true, changed: false, refreshAllowList: [] };
		const done = tx
			.update(seasonParticipant)
			.set({ status: 'active', reason: null })
			.where(and(where, eq(seasonParticipant.status, 'pending')))
			.run();
		if (done.changes !== 1) return { ok: false, error: 'not_pending' };
		audit(tx, {
			at: now,
			actor,
			action: 'participation.approve',
			target: input.userId,
			payload: { seasonId: input.seasonId }
		});
		if (row.status !== 'scheduled') {
			// an active participant counts in the field and the standings: same as an exit
			const recomputed = recomputeSeason(tx, input.seasonId, now, actor);
			if (!recomputed.ok) throw new RecomputeFailed();
			enqueueSeasonPurge(
				tx,
				`cf_purge:approve:${input.seasonId}:${input.userId}:${now}`,
				now
			);
		}
		return {
			ok: true,
			changed: true,
			refreshAllowList: upcomingTournaments(tx, input.seasonId, now)
		};
	});
}

export type NextStep =
	| 'participation.next.removed'
	| 'participation.next.disqualified'
	| 'participation.next.accept_rules'
	| 'participation.next.await_approval'
	| 'participation.next.join_team'
	| 'participation.next.play';

export interface MyParticipation {
	status: 'pending' | 'active' | 'removed' | 'dq';
	reason: string | null;
	band: string | null;
	bandProvisional: boolean;
	ratingAtJoin: number | null;
	rulesVersionAccepted: string | null;
	needsReacceptance: boolean;
	/** The user is a current member of the season's Lichess team (mirror). */
	inTeam: boolean;
	/** i18n key of what the player does next. */
	nextStep: NextStep;
}

/** The player's own view: status, band and the next step; null when they never joined. */
export function getMyParticipation(
	db: Db,
	input: { seasonId: string; userId: string },
	now: number
): MyParticipation | null {
	const row = db.select().from(season).where(eq(season.id, input.seasonId)).get();
	const part = db
		.select()
		.from(seasonParticipant)
		.where(
			and(
				eq(seasonParticipant.seasonId, input.seasonId),
				eq(seasonParticipant.userId, input.userId)
			)
		)
		.get();
	if (!row || !part) return null;
	const inTeam =
		db
			.select({ userId: teamMember.userId })
			.from(teamMember)
			.where(
				and(
					eq(teamMember.teamId, row.teamId),
					eq(teamMember.userId, input.userId),
					isNull(teamMember.leftAt)
				)
			)
			.get() !== undefined;
	const reaccept = needsReacceptance(db, part, now);
	const status = part.status as MyParticipation['status'];
	const nextStep: NextStep =
		status === 'removed'
			? 'participation.next.removed'
			: status === 'dq'
				? 'participation.next.disqualified'
				: reaccept
					? 'participation.next.accept_rules'
					: status === 'pending'
						? 'participation.next.await_approval'
						: inTeam
							? 'participation.next.play'
							: 'participation.next.join_team';
	return {
		status,
		reason: part.reason,
		band: part.band,
		bandProvisional: part.band !== null && part.ratingPeak90 === null,
		ratingAtJoin: part.ratingAtJoin,
		rulesVersionAccepted: part.rulesVersionAccepted,
		needsReacceptance: reaccept,
		inTeam,
		nextStep
	};
}

export interface ParticipantListing {
	userId: string;
	username: string;
	status: string;
	reason: string | null;
	band: string | null;
	joinedAt: number;
	rulesVersionAccepted: string | null;
}

/** Admin list of a season's participants, optionally of one status, oldest first. */
export function listParticipants(db: Db, seasonId: string, status?: string): ParticipantListing[] {
	return db
		.select({
			userId: seasonParticipant.userId,
			username: user.username,
			status: seasonParticipant.status,
			reason: seasonParticipant.reason,
			band: seasonParticipant.band,
			joinedAt: seasonParticipant.joinedAt,
			rulesVersionAccepted: seasonParticipant.rulesVersionAccepted
		})
		.from(seasonParticipant)
		.innerJoin(user, eq(user.lichessId, seasonParticipant.userId))
		.where(
			and(
				eq(seasonParticipant.seasonId, seasonId),
				status === undefined ? undefined : eq(seasonParticipant.status, status)
			)
		)
		.orderBy(seasonParticipant.joinedAt, seasonParticipant.userId)
		.all();
}
