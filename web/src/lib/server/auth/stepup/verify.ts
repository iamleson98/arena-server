import { and, eq, lt, sql } from 'drizzle-orm';
import type { Db } from '../../db/connection.ts';
import { adminTotp } from '../../db/schema.ts';
import { logger } from '../../http/logger.ts';
import type { Conn } from '../../sync/state.ts';
import { revokeSession, rotateSession, type RotatedSession } from '../sessions.ts';
import { auditAdminAuth, type AdminAuthAction } from './audit.ts';
import { LOCKOUT_WINDOW_MS, MAX_LOCKOUTS, PERMANENT_LOCK, lockoutsSince } from './lockouts.ts';
import { openStoredTotpSecret, sealTotpSecret } from './secret-box.ts';
import { getTotp, hasLiveSession, LOCKOUT_MS, MAX_FAILURES } from './store.ts';
import { matchTotp } from './totp.ts';
import { userActor } from '../../db/ids.ts';

export type CodeFailure = {
	ok: false;
	reason: 'invalid_code' | 'locked' | 'not_enrolled' | 'session_gone' | 'unavailable';
	/** For `locked`: when to try again (absent when only `portal admin reset` unlocks it). */
	retryAfterSeconds?: number;
	permanent?: boolean;
	/** This attempt locked the account and so ended the caller's session. */
	sessionRevoked?: boolean;
};

export type StepUpResult =
	{ ok: true; session: RotatedSession; verifiedUntil: number } | CodeFailure;

type Check = {
	userId: number;
	sessionId: string;
	code: string;
	accessEmail: string | null;
	now: number;
	/** `key` seals; `previousKey` (a rotation in progress) only opens. */
	key: Buffer;
	previousKey?: Buffer;
};

/**
 * The shared check, inside the caller's immediate transaction (so a second process, the CLI,
 * cannot interleave):
 *
 * - a locked account is refused before the code is looked at;
 * - a code must match a step inside the window AND be newer than `last_step` (replay), and the
 *   step is stored by a compare-and-set (`last_step < step`): two requests cannot both spend it;
 * - 5 wrong codes lock the account for 15 minutes AND end the session that tried them; the 3rd
 *   lockout within 24 h keeps it locked until `portal admin reset`;
 * - a secret that opens only with the previous key is re-sealed with the current one;
 * - every outcome writes its audit row in the same transaction.
 */
function checkCode(
	tx: Conn,
	input: Check
): { ok: true; step: number; resealed: boolean } | CodeFailure {
	const { userId, sessionId, accessEmail, now } = input;
	const note = (action: AdminAuthAction, payload?: Record<string, unknown>) =>
		auditAdminAuth(tx, {
			at: now,
			actor: userActor(userId),
			action,
			target: userActor(userId),
			accessEmail,
			payload
		});

	const row = getTotp(tx, userId);
	if (!row) {
		note('admin.stepup.refused', { reason: 'not_enrolled' });
		return { ok: false, reason: 'not_enrolled' };
	}
	if (!hasLiveSession(tx, sessionId, userId, now)) {
		note('admin.stepup.refused', { reason: 'session_gone' });
		return { ok: false, reason: 'session_gone' };
	}
	if (row.lockedUntil !== null && row.lockedUntil > now) {
		const permanent = row.lockedUntil >= PERMANENT_LOCK;
		const retryAfterSeconds = Math.ceil((row.lockedUntil - now) / 1000);
		note('admin.stepup.blocked', permanent ? { permanent } : { retryAfterSeconds });
		return permanent
			? { ok: false, reason: 'locked', permanent }
			: { ok: false, reason: 'locked', retryAfterSeconds };
	}
	const opened = openStoredTotpSecret(
		row.secretEnc,
		{ current: input.key, previous: input.previousKey },
		userId
	);
	if (!opened) {
		// the wrong ADMIN_SECRET_KEY is the operator's problem, not a failed attempt
		logger.error('could not open the stored TOTP secret (wrong ADMIN_SECRET_KEY?)');
		note('admin.stepup.refused', { reason: 'unavailable' });
		return { ok: false, reason: 'unavailable' };
	}
	const { secret } = opened;

	const step = matchTotp(secret, input.code, now, row.lastStep);
	if (step !== null) {
		const spent = tx
			.update(adminTotp)
			.set({
				lastStep: step,
				failedCount: 0,
				lockedUntil: null,
				...(opened.reseal ? { secretEnc: sealTotpSecret(secret, input.key, userId) } : {})
			})
			.where(and(eq(adminTotp.userId, userId), lt(adminTotp.lastStep, step)))
			.run();
		if (spent.changes === 1) return { ok: true, step, resealed: opened.reseal };
	}

	const counted = tx
		.update(adminTotp)
		.set({ failedCount: sql`${adminTotp.failedCount} + 1` })
		.where(eq(adminTotp.userId, userId))
		.returning({ failedCount: adminTotp.failedCount })
		.get();
	const attempts = counted?.failedCount ?? MAX_FAILURES;
	// a code that is right but already spent (or older than the last one) is a replay
	const reason = matchTotp(secret, input.code, now, -1) !== null ? 'replay' : 'wrong_code';
	if (attempts < MAX_FAILURES) {
		note('admin.stepup.failure', { reason, attempts });
		return { ok: false, reason: 'invalid_code' };
	}

	const lockouts = lockoutsSince(tx, userId, now - LOCKOUT_WINDOW_MS) + 1;
	const permanent = lockouts >= MAX_LOCKOUTS;
	const lockedUntil = permanent ? PERMANENT_LOCK : now + LOCKOUT_MS;
	tx.update(adminTotp)
		.set({ failedCount: 0, lockedUntil })
		.where(eq(adminTotp.userId, userId))
		.run();
	revokeSession(tx, sessionId);
	note('admin.stepup.lockout', {
		reason,
		lockoutsIn24h: lockouts,
		sessionRevoked: true,
		...(permanent ? { permanent } : { lockedUntil })
	});
	return permanent
		? { ok: false, reason: 'locked', permanent, sessionRevoked: true }
		: {
				ok: false,
				reason: 'locked',
				retryAfterSeconds: LOCKOUT_MS / 1000,
				sessionRevoked: true
			};
}

/**
 * The admin step-up: proves the second factor on this session. Success rotates the session: a
 * new token and row with `adminVerifiedUntil = min(now + verifiedForMs, absolute expiry)`; the
 * old row is deleted, so a token stolen before the step-up gains nothing.
 */
export function verifyStepUp(db: Db, input: Check & { verifiedForMs: number }): StepUpResult {
	return db.transaction(
		(tx): StepUpResult => {
			const checked = checkCode(tx, input);
			if (!checked.ok) return checked;
			const rotated = rotateSession(tx, input.sessionId, input.now, {
				verifiedForMs: input.verifiedForMs
			});
			if (rotated === null) throw new Error('the session to rotate disappeared');
			auditAdminAuth(tx, {
				at: input.now,
				actor: userActor(input.userId),
				action: 'admin.stepup.success',
				target: userActor(input.userId),
				accessEmail: input.accessEmail,
				payload: {
					verifiedUntil: rotated.adminVerifiedUntil,
					...(checked.resealed ? { resealed: true } : {})
				}
			});
			return {
				ok: true,
				session: rotated,
				verifiedUntil: rotated.adminVerifiedUntil ?? input.now
			};
		},
		{ behavior: 'immediate' }
	);
}

/**
 * A fresh code for one irreversible action (finalise, publish the podium, disqualify, revoke a
 * trophy): the same checks and counters as the step-up, but nothing is rotated. The step is
 * spent, so the same code cannot authorise a second action. `purpose` names the action in the
 * audit row.
 */
export function verifyFreshCode(
	db: Db,
	input: Check & { purpose: string }
): { ok: true } | CodeFailure {
	return db.transaction(
		(tx): { ok: true } | CodeFailure => {
			const checked = checkCode(tx, input);
			if (!checked.ok) return checked;
			auditAdminAuth(tx, {
				at: input.now,
				actor: userActor(input.userId),
				action: 'admin.code.success',
				target: userActor(input.userId),
				accessEmail: input.accessEmail,
				payload: { purpose: input.purpose, ...(checked.resealed ? { resealed: true } : {}) }
			});
			return { ok: true };
		},
		{ behavior: 'immediate' }
	);
}
