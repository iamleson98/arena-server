import { and, eq, gt, isNull, or, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { Db } from '../db/connection.ts';
import { season, seasonInvite, seasonParticipant, user } from '../db/schema.ts';
import { userActor } from '../db/ids.ts';
import { joinEligibility, type JoinDenyReason, type SeasonState } from '../season/index.ts';
import { effectiveConfig } from '../seasons/config.ts';
import { hashInviteCode } from '../seasons/invites.ts';
import { enqueuePlayerPurge } from '../standings/purge.ts';
import { audit } from '../standings/audit.ts';
import { recomputeSeason } from '../standings/recompute.ts';
import type { Conn } from '../sync/state.ts';
import { getCurrentRules, needsReacceptance, recordAccountAcceptance } from './rules.ts';

// Participation: how a signed-in player enters a season and what their status means.
//
//   pending  waiting for an admin: `approval` and `invite_only` seasons (the season module's
//            `joinEligibility.initialStatus`).
//   active   approved: `open` seasons at once, others after `approveParticipant`.
//   removed / dq  out; results stop counting.
export const JoinInput = z.object({
	seasonId: z.string().min(1),
	userId: z.number().int().positive(),
	inviteCode: z.string().trim().min(1).max(128).optional(),
	acceptedRulesVersion: z.string().min(1).max(64).optional()
});
export type JoinInput = z.input<typeof JoinInput>;

export type JoinResult =
	| {
			ok: true;
			changed: boolean;
			status: 'pending' | 'active';
	  }
	| {
			ok: false;
			error: 'invalid_input' | 'unknown_season' | 'not_allowed' | 'no_rules_published';
	  }
	| { ok: false; error: 'not_eligible'; reasons: readonly JoinDenyReason[] };

function recordJoin(
	tx: Conn,
	input: {
		seasonId: string;
		userId: number;
		status: 'pending' | 'active';
		version: string | null;
		inviteId: string | null;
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
			inviteId: input.inviteId
		})
		.run();
	// the rules accepted to join are the account's too (the play ticket checks the account)
	if (input.version !== null) recordAccountAcceptance(tx, input.userId, input.version, now);
	audit(tx, {
		at: now,
		actor: userActor(input.userId),
		action: 'participation.join',
		target: userActor(input.userId),
		payload: {
			seasonId: input.seasonId,
			status: input.status,
			rulesVersion: input.version,
			inviteId: input.inviteId
		}
	});
}

/**
 * A player joins a season. Everything (invite use, participant row, audit) is one transaction, so
 * a refusal leaves no trace. Joining twice is a no-op.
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
				return { ok: true, changed: false, status: existing.status };
			}
			return { ok: false, error: 'not_allowed' };
		}

		const account = tx
			.select({ disabled: user.disabled })
			.from(user)
			.where(eq(user.id, userId))
			.get();
		if (!account) return { ok: false, error: 'not_allowed' };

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
		const decision = joinEligibility({
			config: cfg,
			seasonState: row.status as SeasonState,
			account: { disabled: account.disabled },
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
		recordJoin(
			tx,
			{
				seasonId,
				userId,
				status: decision.initialStatus,
				version: rulesAccepted && current ? current.version : null,
				inviteId
			},
			now
		);
		return { ok: true, changed: true, status: decision.initialStatus };
	});
}

class RecomputeFailed extends Error {}

export type ExitResult =
	| { ok: true; changed: boolean }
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

/** Shared by `leaveSeason` and `removeParticipant`: status `removed` (CAS), audit, recompute. */
function exitSeason(
	db: Db,
	args: { seasonId: string; userId: number; reason: string; action: string; actor: string },
	now: number
): ExitResult {
	try {
		return db.transaction((tx): ExitResult => {
			const row = tx.select().from(season).where(eq(season.id, args.seasonId)).get();
			if (!row) return { ok: false, error: 'unknown_season' };
			if (row.status === 'final') return { ok: false, error: 'season_final' };
			// An admin does not drop somebody from frozen standings with a plain reason: that is a
			// disqualification (reason, fresh code, its own audit entry).
			if (row.frozenAt !== null && args.actor !== userActor(args.userId)) {
				return { ok: false, error: 'use_disqualify' };
			}
			const where = and(
				eq(seasonParticipant.seasonId, args.seasonId),
				eq(seasonParticipant.userId, args.userId)
			);
			const part = tx.select().from(seasonParticipant).where(where).get();
			if (!part) return { ok: false, error: 'not_participant' };
			if (part.status === 'dq') return { ok: false, error: 'already_dq' };
			if (part.status === 'removed') return { ok: true, changed: false };
			const done = tx
				.update(seasonParticipant)
				.set({ status: 'removed', reason: args.reason })
				.where(and(where, eq(seasonParticipant.status, part.status)))
				.run();
			if (done.changes !== 1) return { ok: true, changed: false };
			audit(tx, {
				at: now,
				actor: args.actor,
				action: args.action,
				target: userActor(args.userId),
				payload: {
					seasonId: args.seasonId,
					previousStatus: part.status,
					reason: args.reason
				}
			});
			if (row.status !== 'scheduled') {
				const recomputed = recomputeSeason(tx, args.seasonId, now, args.actor);
				if (!recomputed.ok) throw new RecomputeFailed();
				enqueuePlayerPurge(
					tx,
					[args.userId],
					`cf_purge:exit:${args.seasonId}:${args.userId}:${now}`,
					now
				);
			}
			return { ok: true, changed: true };
		});
	} catch (error) {
		if (error instanceof RecomputeFailed) return { ok: false, error: 'recompute_failed' };
		throw error;
	}
}

/** A player leaves a season (status `removed`, reason `left`). */
export function leaveSeason(
	db: Db,
	input: { seasonId: string; userId: number },
	now: number
): ExitResult {
	return exitSeason(
		db,
		{
			...input,
			reason: 'left',
			action: 'participation.leave',
			actor: userActor(input.userId)
		},
		now
	);
}

const RemoveInput = z.object({
	seasonId: z.string().min(1),
	userId: z.number().int().positive(),
	reason: z.string().trim().min(1).max(500)
});

/**
 * Admin removal: status `removed` with a reason. Disqualification is the standings service's job,
 * not this one's.
 */
export function removeParticipant(
	db: Db,
	input: { seasonId: string; userId: number; reason: string },
	actor: string,
	now: number = Date.now()
): ExitResult {
	const parsed = RemoveInput.safeParse(input);
	if (!parsed.success) return { ok: false, error: 'invalid_input' };
	return exitSeason(db, { ...parsed.data, action: 'participation.remove', actor }, now);
}

export type ApproveResult =
	| { ok: true; changed: boolean }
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

/** Admin approval of a pending participant (CAS `pending` -> `active`). */
export function approveParticipant(
	db: Db,
	input: { seasonId: string; userId: number },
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
	input: { seasonId: string; userId: number },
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
		if (part.status === 'active') return { ok: true, changed: false };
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
			target: userActor(input.userId),
			payload: { seasonId: input.seasonId }
		});
		if (row.status !== 'scheduled') {
			// an active participant counts in the field and the standings: same as an exit
			const recomputed = recomputeSeason(tx, input.seasonId, now, actor);
			if (!recomputed.ok) throw new RecomputeFailed();
			enqueuePlayerPurge(
				tx,
				[input.userId],
				`cf_purge:approve:${input.seasonId}:${input.userId}:${now}`,
				now
			);
		}
		return { ok: true, changed: true };
	});
}

export type NextStep =
	| 'participation.next.removed'
	| 'participation.next.disqualified'
	| 'participation.next.accept_rules'
	| 'participation.next.await_approval'
	| 'participation.next.play';

export interface MyParticipation {
	status: 'pending' | 'active' | 'removed' | 'dq';
	reason: string | null;
	rulesVersionAccepted: string | null;
	needsReacceptance: boolean;
	/** i18n key of what the player does next. */
	nextStep: NextStep;
}

/** The player's own view: status and the next step; null when they never joined. */
export function getMyParticipation(
	db: Db,
	input: { seasonId: string; userId: number },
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
						: 'participation.next.play';
	return {
		status,
		reason: part.reason,
		rulesVersionAccepted: part.rulesVersionAccepted,
		needsReacceptance: reaccept,
		nextStep
	};
}

export interface ParticipantListing {
	userId: number;
	displayName: string;
	status: string;
	reason: string | null;
	joinedAt: number;
	rulesVersionAccepted: string | null;
}

/** Admin list of a season's participants, optionally of one status, oldest first. */
export function listParticipants(db: Db, seasonId: string, status?: string): ParticipantListing[] {
	return db
		.select({
			userId: seasonParticipant.userId,
			displayName: user.displayName,
			status: seasonParticipant.status,
			reason: seasonParticipant.reason,
			joinedAt: seasonParticipant.joinedAt,
			rulesVersionAccepted: seasonParticipant.rulesVersionAccepted
		})
		.from(seasonParticipant)
		.innerJoin(user, eq(user.id, seasonParticipant.userId))
		.where(
			and(
				eq(seasonParticipant.seasonId, seasonId),
				status === undefined ? undefined : eq(seasonParticipant.status, status)
			)
		)
		.orderBy(seasonParticipant.joinedAt, seasonParticipant.userId)
		.all();
}
