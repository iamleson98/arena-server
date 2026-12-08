import { randomBytes } from 'node:crypto';
import { and, eq, ne } from 'drizzle-orm';
import type { Db } from '../../db/connection.ts';
import { adminEnrolCode, adminTotp } from '../../db/schema.ts';
import { rotateSession, type RotatedSession } from '../sessions.ts';
import { auditAdminAuth } from './audit.ts';
import { base32Encode } from './base32.ts';
import { openBytes, sealBytes, sealTotpSecret } from './secret-box.ts';
import {
	consumeEnrolCode,
	ENROL_CODE_TTL_MS,
	getTotp,
	hasLiveSession,
	spentEnrolCodeExists
} from './store.ts';
import { matchTotp, otpauthUri, TOTP_SECRET_BYTES } from './totp.ts';

const PENDING_CONTEXT = 'admin-enrol';
const EXPIRY_BYTES = 8;
const BLOB_HEAD = EXPIRY_BYTES + TOTP_SECRET_BYTES;

/** The pending blob: expiry (8 bytes), secret (20), then the id of the spent enrolment code. */
const packPending = (expiresAt: number, secret: Uint8Array, codeId: string): Buffer => {
	const expiry = Buffer.alloc(EXPIRY_BYTES);
	expiry.writeBigUInt64BE(BigInt(expiresAt));
	return Buffer.concat([expiry, secret, Buffer.from(codeId)]);
};

const unpackPending = (
	blob: Buffer | null
): { expiresAt: number; secret: Buffer; codeId: string } | null =>
	blob && blob.length > BLOB_HEAD
		? {
				expiresAt: Number(blob.readBigUInt64BE(0)),
				secret: blob.subarray(EXPIRY_BYTES, BLOB_HEAD),
				codeId: blob.subarray(BLOB_HEAD).toString()
			}
		: null;

type Who = { lichessId: string; accessEmail: string | null; now: number; key: Buffer };

export type EnrolStarted = {
	secretBase32: string;
	otpauthUri: string;
	/** Sealed secret and expiry, echoed back by the page to finish the enrolment. */
	pending: string;
	expiresAt: number;
};

const secretView = (secret: Uint8Array, lichessId: string, issuer: string) => {
	const secretBase32 = base32Encode(secret);
	return { secretBase32, otpauthUri: otpauthUri({ secretBase32, account: lichessId, issuer }) };
};

export type BeginEnrol =
	({ ok: true } & EnrolStarted) | { ok: false; reason: 'invalid_code' | 'already_enrolled' };

/**
 * First half of an enrolment: the CLI code is spent (one compare-and-set, bound to this account)
 * and a fresh 160-bit secret is generated. Nothing about the secret is stored yet: it is
 * returned once for display and, sealed with the admin key and bound to this account, as a blob
 * the page posts back with the first code. A lost page costs a new code from the CLI.
 */
export function beginEnrol(db: Db, input: Who & { code: string; issuer: string }): BeginEnrol {
	const { lichessId, accessEmail, now, key } = input;
	return db.transaction(
		(tx): BeginEnrol => {
			const refuse = (reason: string) =>
				auditAdminAuth(tx, {
					at: now,
					actor: lichessId,
					action: 'admin.enrol.refused',
					target: lichessId,
					accessEmail,
					payload: { reason }
				});
			if (getTotp(tx, lichessId)) {
				refuse('already_enrolled');
				return { ok: false, reason: 'already_enrolled' };
			}
			const consumed = consumeEnrolCode(tx, { lichessId, code: input.code, now });
			if (!consumed.ok) {
				refuse(consumed.reason);
				return { ok: false, reason: 'invalid_code' };
			}
			// every other code row of the account goes: an older pending enrolment (its spent code
			// row) is cancelled, so only the newest enrolment can finish
			tx.delete(adminEnrolCode)
				.where(
					and(eq(adminEnrolCode.userId, lichessId), ne(adminEnrolCode.id, consumed.id))
				)
				.run();
			const secret = randomBytes(TOTP_SECRET_BYTES);
			const expiresAt = now + ENROL_CODE_TTL_MS;
			auditAdminAuth(tx, {
				at: now,
				actor: lichessId,
				action: 'admin.enrol.begin',
				target: lichessId,
				accessEmail
			});
			return {
				ok: true,
				...secretView(secret, lichessId, input.issuer),
				pending: sealBytes(
					packPending(expiresAt, secret, consumed.id),
					key,
					PENDING_CONTEXT,
					lichessId
				),
				expiresAt
			};
		},
		{ behavior: 'immediate' }
	);
}

export type CompleteEnrol =
	| { ok: true; session: RotatedSession }
	| { ok: false; reason: 'invalid_code' | 'expired' | 'already_enrolled' | 'session_gone' };

/**
 * Second half: the blob must open (right key, right account, not expired) and the code must be
 * valid for its secret. Only then is the TOTP row written, sealed, with the first code's step
 * as `last_step` (it cannot be replayed), and the session rotated with a fresh step-up (the
 * person just proved the second factor). One transaction; the audit row commits with it.
 */
export function completeEnrol(
	db: Db,
	input: Who & { pending: string; code: string; sessionId: string; verifiedForMs: number }
): CompleteEnrol {
	const { lichessId, accessEmail, now, key } = input;
	return db.transaction(
		(tx): CompleteEnrol => {
			const fail = (reason: string, result: CompleteEnrol): CompleteEnrol => {
				auditAdminAuth(tx, {
					at: now,
					actor: lichessId,
					action: 'admin.enrol.failure',
					target: lichessId,
					accessEmail,
					payload: { reason }
				});
				return result;
			};
			if (!hasLiveSession(tx, input.sessionId, lichessId, now)) {
				return fail('session_gone', { ok: false, reason: 'session_gone' });
			}
			const pending = unpackPending(
				openBytes(input.pending, key, PENDING_CONTEXT, lichessId)
			);
			if (!pending) return fail('bad_blob', { ok: false, reason: 'expired' });
			if (pending.expiresAt <= now) return fail('expired', { ok: false, reason: 'expired' });
			// a reset (or anything else that removed the spent code) cancels the pending enrolment
			if (!spentEnrolCodeExists(tx, pending.codeId, lichessId)) {
				return fail('cancelled', { ok: false, reason: 'expired' });
			}
			const { secret } = pending;
			if (getTotp(tx, lichessId)) {
				return fail('already_enrolled', { ok: false, reason: 'already_enrolled' });
			}
			const step = matchTotp(secret, input.code, now, 0);
			if (step === null) return fail('wrong_code', { ok: false, reason: 'invalid_code' });

			tx.insert(adminTotp)
				.values({
					userId: lichessId,
					secretEnc: sealTotpSecret(secret, key, lichessId),
					lastStep: step,
					failedCount: 0,
					lockedUntil: null,
					enrolledAt: now
				})
				.run();
			const rotated = rotateSession(tx, input.sessionId, now, {
				verifiedForMs: input.verifiedForMs
			});
			if (rotated === null) throw new Error('the session to rotate disappeared');
			auditAdminAuth(tx, {
				at: now,
				actor: lichessId,
				action: 'admin.enrol.complete',
				target: lichessId,
				accessEmail,
				payload: { verifiedUntil: rotated.adminVerifiedUntil }
			});
			return { ok: true, session: rotated };
		},
		{ behavior: 'immediate' }
	);
}

/**
 * The secret of a pending enrolment again, for a page that must show it after a wrong first code;
 * `null` once the blob is expired, damaged or someone else's.
 */
export function peekEnrol(input: Who & { pending: string; issuer: string }): EnrolStarted | null {
	const pending = unpackPending(
		openBytes(input.pending, input.key, PENDING_CONTEXT, input.lichessId)
	);
	if (!pending || pending.expiresAt <= input.now) return null;
	return {
		...secretView(pending.secret, input.lichessId, input.issuer),
		pending: input.pending,
		expiresAt: pending.expiresAt
	};
}
