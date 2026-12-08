import { and, desc, eq, lte, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { Db } from '../db/connection.ts';
import {
	appeal,
	flagReport,
	season,
	seasonParticipant,
	seasonStanding,
	user
} from '../db/schema.ts';
import { ulid, userActor } from '../db/ids.ts';
import { audit } from '../standings/audit.ts';
import type { Conn } from '../sync/state.ts';

export const APPEAL_TEXT_MAX = 2000;
/** Appeals one player may file in a season, withdrawn ones included: a withdrawal cannot be a loop. */
export const APPEAL_MAX_FILINGS = 3;
/** Ranked this high, a player may appeal even without being excluded. */
export const APPEAL_TOP_RANK = 20;

export const CreateAppealInput = z.object({
	seasonId: z.string().min(1),
	userId: z.number().int().positive(),
	text: z.string().trim().min(1).max(APPEAL_TEXT_MAX)
});
export type CreateAppealInput = z.input<typeof CreateAppealInput>;

export type CreateAppealResult =
	| { ok: true; appealId: string; deadlineAt: number }
	| {
			ok: false;
			error:
				| 'invalid_input'
				| 'unknown_season'
				| 'not_in_review'
				| 'no_deadline'
				| 'window_closed'
				| 'not_participant'
				| 'not_entitled'
				| 'already_open'
				| 'already_decided'
				| 'refile_limit';
	  };

const isFlagged = (conn: Conn, seasonId: string, userId: number): boolean => {
	const account = conn
		.select({ disabled: user.disabled })
		.from(user)
		.where(eq(user.id, userId))
		.get();
	if (account?.disabled) return true;
	return (
		conn
			.select({ id: flagReport.id })
			.from(flagReport)
			.where(and(eq(flagReport.seasonId, seasonId), eq(flagReport.userId, userId)))
			.get() !== undefined
	);
};

/**
 * A participant who was excluded (removed or disqualified), is flagged, or ranks in the top 20 may
 * appeal, only while the season is in `review` and before the review window ends
 * (`season.review_ends_at`, stored as the appeal's `deadline_at`); one open appeal per season.
 */
export function createAppeal(db: Db, input: CreateAppealInput, now: number): CreateAppealResult {
	const parsed = CreateAppealInput.safeParse(input);
	if (!parsed.success) return { ok: false, error: 'invalid_input' };
	const { seasonId, userId, text } = parsed.data;
	return db.transaction((tx): CreateAppealResult => {
		const row = tx.select().from(season).where(eq(season.id, seasonId)).get();
		if (!row) return { ok: false, error: 'unknown_season' };
		if (row.status !== 'review') return { ok: false, error: 'not_in_review' };
		if (row.reviewEndsAt === null) return { ok: false, error: 'no_deadline' };
		if (now >= row.reviewEndsAt) return { ok: false, error: 'window_closed' };
		const part = tx
			.select()
			.from(seasonParticipant)
			.where(
				and(eq(seasonParticipant.seasonId, seasonId), eq(seasonParticipant.userId, userId))
			)
			.get();
		if (!part) return { ok: false, error: 'not_participant' };
		const ranked =
			tx
				.select({ rank: seasonStanding.rank })
				.from(seasonStanding)
				.where(
					and(
						eq(seasonStanding.seasonId, seasonId),
						eq(seasonStanding.userId, userId),
						lte(seasonStanding.rank, APPEAL_TOP_RANK)
					)
				)
				.get() !== undefined;
		const entitled =
			part.status === 'dq' ||
			part.status === 'removed' ||
			isFlagged(tx, seasonId, userId) ||
			ranked;
		if (!entitled) return { ok: false, error: 'not_entitled' };
		// one appeal per player per season at a time (the unique index says the same): an open one, or
		// one already answered, blocks a new one; only a withdrawn one frees the slot, a few times
		const earlier = tx
			.select({ status: appeal.status })
			.from(appeal)
			.where(and(eq(appeal.seasonId, seasonId), eq(appeal.userId, userId)))
			.all();
		if (earlier.some((a) => a.status === 'open')) return { ok: false, error: 'already_open' };
		if (earlier.some((a) => a.status !== 'withdrawn')) {
			return { ok: false, error: 'already_decided' };
		}
		if (earlier.length >= APPEAL_MAX_FILINGS) return { ok: false, error: 'refile_limit' };
		const appealId = ulid(now);
		tx.insert(appeal)
			.values({
				id: appealId,
				seasonId,
				userId,
				text,
				deadlineAt: row.reviewEndsAt,
				createdAt: now
			})
			.run();
		audit(tx, {
			at: now,
			actor: userActor(userId),
			action: 'appeal.create',
			target: appealId,
			payload: { seasonId, appealId, participantStatus: part.status, length: text.length }
		});
		return { ok: true, appealId, deadlineAt: row.reviewEndsAt };
	});
}

/**
 * What an accepted appeal asks the caller to do. Never applied here: the admin action applies it
 * through the standings service (and the audit log shows who did).
 */
export type AppealFollowUp =
	| { type: 'reinstate_participant'; seasonId: string; userId: number }
	| { type: 'clear_flag'; seasonId: string; userId: number }
	| { type: 'review_standing'; seasonId: string; userId: number };

export const DecideAppealInput = z.object({
	appealId: z.string().min(1),
	decision: z.enum(['accept', 'reject']),
	reply: z.string().trim().min(1).max(APPEAL_TEXT_MAX)
});
export type DecideAppealInput = z.input<typeof DecideAppealInput>;

export type DecideAppealResult =
	| { ok: true; followUp: AppealFollowUp | null }
	| { ok: false; error: 'invalid_input' | 'unknown_appeal' | 'not_open' };

/** Admin decision (CAS on `open`), audited. Accepting returns the follow-up to apply; rejecting none. */
export function decideAppeal(
	db: Db,
	input: DecideAppealInput,
	actor: string,
	now: number = Date.now()
): DecideAppealResult {
	const parsed = DecideAppealInput.safeParse(input);
	if (!parsed.success) return { ok: false, error: 'invalid_input' };
	const { appealId, decision, reply } = parsed.data;
	return db.transaction((tx): DecideAppealResult => {
		const row = tx.select().from(appeal).where(eq(appeal.id, appealId)).get();
		if (!row) return { ok: false, error: 'unknown_appeal' };
		const done = tx
			.update(appeal)
			.set({
				status: decision === 'accept' ? 'accepted' : 'rejected',
				decision,
				decidedBy: actor,
				decidedAt: now,
				reply
			})
			.where(and(eq(appeal.id, appealId), eq(appeal.status, 'open')))
			.run();
		if (done.changes !== 1) return { ok: false, error: 'not_open' };
		let followUp: AppealFollowUp | null = null;
		if (decision === 'accept') {
			const part = tx
				.select()
				.from(seasonParticipant)
				.where(
					and(
						eq(seasonParticipant.seasonId, row.seasonId),
						eq(seasonParticipant.userId, row.userId)
					)
				)
				.get();
			const target = { seasonId: row.seasonId, userId: row.userId };
			followUp =
				part?.status === 'dq' || part?.status === 'removed'
					? { type: 'reinstate_participant', ...target }
					: isFlagged(tx, row.seasonId, row.userId)
						? { type: 'clear_flag', ...target }
						: { type: 'review_standing', ...target };
		}
		audit(tx, {
			at: now,
			actor,
			action: 'appeal.decide',
			target: appealId,
			payload: {
				seasonId: row.seasonId,
				appealId,
				userId: row.userId,
				decision,
				followUp: followUp?.type ?? null
			}
		});
		return { ok: true, followUp };
	});
}

export type WithdrawAppealResult =
	{ ok: true } | { ok: false; error: 'unknown_appeal' | 'not_open' };

/** The appellant withdraws their own open appeal. */
export function withdrawAppeal(
	db: Db,
	input: { appealId: string; userId: number },
	now: number
): WithdrawAppealResult {
	return db.transaction((tx): WithdrawAppealResult => {
		const row = tx
			.select()
			.from(appeal)
			.where(and(eq(appeal.id, input.appealId), eq(appeal.userId, input.userId)))
			.get();
		if (!row) return { ok: false, error: 'unknown_appeal' };
		const done = tx
			.update(appeal)
			.set({ status: 'withdrawn', decidedAt: now })
			.where(and(eq(appeal.id, input.appealId), eq(appeal.status, 'open')))
			.run();
		if (done.changes !== 1) return { ok: false, error: 'not_open' };
		audit(tx, {
			at: now,
			actor: userActor(input.userId),
			action: 'appeal.withdraw',
			target: input.appealId,
			payload: { seasonId: row.seasonId, appealId: input.appealId }
		});
		return { ok: true };
	});
}

export interface AppealListing {
	id: string;
	seasonId: string;
	userId: number;
	displayName: string;
	text: string;
	status: string;
	deadlineAt: number;
	decision: string | null;
	decidedBy: string | null;
	decidedAt: number | null;
	reply: string | null;
	createdAt: number;
}

/** Appeals of a season, newest first, optionally of one status (admin). */
export function listAppeals(db: Db, seasonId: string, status?: string): AppealListing[] {
	return db
		.select({
			id: appeal.id,
			seasonId: appeal.seasonId,
			userId: appeal.userId,
			displayName: user.displayName,
			text: appeal.text,
			status: appeal.status,
			deadlineAt: appeal.deadlineAt,
			decision: appeal.decision,
			decidedBy: appeal.decidedBy,
			decidedAt: appeal.decidedAt,
			reply: appeal.reply,
			createdAt: appeal.createdAt
		})
		.from(appeal)
		.innerJoin(user, eq(user.id, appeal.userId))
		.where(
			and(
				eq(appeal.seasonId, seasonId),
				status === undefined ? undefined : eq(appeal.status, status)
			)
		)
		.orderBy(desc(appeal.createdAt), desc(appeal.id))
		.all();
}

/**
 * The player's appeal of a season: the live one (open or decided) if there is one, else the latest
 * withdrawn one; null when they never appealed. One row, whatever the history.
 */
export function getMyAppeal(db: Db, seasonId: string, userId: number) {
	return (
		db
			.select()
			.from(appeal)
			.where(and(eq(appeal.seasonId, seasonId), eq(appeal.userId, userId)))
			.orderBy(sql`${appeal.status} = 'withdrawn'`, desc(appeal.createdAt), desc(appeal.id))
			.limit(1)
			.get() ?? null
	);
}
