import { randomBytes } from 'node:crypto';
import { and, eq, gt, isNotNull, isNull, lt, or, sql } from 'drizzle-orm';
import { adminEnrolCode, adminTotp, session } from '../../db/schema.ts';
import type { Conn } from '../../sync/state.ts';
import { sha256Hex } from '../crypto.ts';
import { auditAdminAuth } from './audit.ts';
import { base32Encode } from './base32.ts';

/** An enrolment code works once, within 15 minutes. */
export const ENROL_CODE_TTL_MS = 15 * 60_000;
const ENROL_CODE_BYTES = 20; // 160 random bits
const PURGE_AFTER_MS = 24 * 3_600_000;
const CODE_SHAPE = /^[A-Z2-7]{32}$/;

export const MAX_FAILURES = 5;
export const LOCKOUT_MS = 15 * 60_000;

/** The code as typed or pasted (case, spaces and dashes ignored); `null` when it cannot be one. */
export function normalizeEnrolCode(raw: string): string | null {
	const code = raw.toUpperCase().replace(/[\s-]/g, '');
	return CODE_SHAPE.test(code) ? code : null;
}

/** `ABCD-EFGH-...`: eight groups of four, easier to read aloud and to paste. */
export const formatEnrolCode = (code: string): string => code.match(/.{4}/g)?.join('-') ?? code;

export const getTotp = (conn: Conn, lichessId: string) =>
	conn.select().from(adminTotp).where(eq(adminTotp.userId, lichessId)).get();

/** The session still exists, is this account's and has not reached its absolute expiry. */
export const hasLiveSession = (
	conn: Conn,
	sessionId: string,
	lichessId: string,
	now: number
): boolean =>
	conn
		.select({ id: session.id })
		.from(session)
		.where(
			and(
				eq(session.id, sessionId),
				eq(session.userId, lichessId),
				gt(session.expiresAt, now)
			)
		)
		.get() !== undefined;

/**
 * Issues a single-use enrolment code for `lichessId` (the server CLI only). Only the SHA-256
 * is stored; the code itself is returned once. Earlier unused codes of the user stop working,
 * and long-expired rows are swept on the way.
 */
export function issueEnrolCode(
	conn: Conn,
	input: { lichessId: string; actor: string; now: number }
): { code: string; expiresAt: number } {
	const code = base32Encode(randomBytes(ENROL_CODE_BYTES));
	const expiresAt = input.now + ENROL_CODE_TTL_MS;
	conn.delete(adminEnrolCode)
		.where(
			or(
				and(eq(adminEnrolCode.userId, input.lichessId), isNull(adminEnrolCode.usedAt)),
				lt(adminEnrolCode.expiresAt, input.now - PURGE_AFTER_MS)
			)
		)
		.run();
	conn.insert(adminEnrolCode)
		.values({
			id: crypto.randomUUID(),
			userId: input.lichessId,
			codeHash: sha256Hex(code),
			expiresAt,
			createdAt: input.now
		})
		.run();
	auditAdminAuth(conn, {
		at: input.now,
		actor: input.actor,
		action: 'admin.enrol.code_issued',
		target: input.lichessId,
		payload: { expiresAt }
	});
	return { code, expiresAt };
}

export type ConsumeFailure = 'malformed' | 'unknown' | 'expired' | 'used' | 'wrong_user';

/**
 * Spends an enrolment code: one compare-and-set that matches the hash, the account, "unused"
 * and "not expired" together, so two requests cannot both win and a code issued to someone
 * else does nothing. Why it failed is returned for the audit log only; callers show one
 * message for every reason.
 */
export function consumeEnrolCode(
	conn: Conn,
	input: { lichessId: string; code: string; now: number }
): { ok: true; id: string } | { ok: false; reason: ConsumeFailure } {
	const code = normalizeEnrolCode(input.code);
	if (code === null) return { ok: false, reason: 'malformed' };
	const hash = sha256Hex(code);
	const won = conn
		.update(adminEnrolCode)
		.set({ usedAt: input.now })
		.where(
			and(
				eq(adminEnrolCode.codeHash, hash),
				eq(adminEnrolCode.userId, input.lichessId),
				isNull(adminEnrolCode.usedAt),
				gt(adminEnrolCode.expiresAt, input.now)
			)
		)
		.returning({ id: adminEnrolCode.id })
		.get();
	if (won) return { ok: true, id: won.id };
	const row = conn.select().from(adminEnrolCode).where(eq(adminEnrolCode.codeHash, hash)).get();
	if (!row) return { ok: false, reason: 'unknown' };
	if (row.userId !== input.lichessId) return { ok: false, reason: 'wrong_user' };
	if (row.usedAt !== null) return { ok: false, reason: 'used' };
	return { ok: false, reason: 'expired' };
}

/** The enrolment code row a pending enrolment was started with is still there (a reset removes it). */
export const spentEnrolCodeExists = (conn: Conn, id: string, lichessId: string): boolean =>
	conn
		.select({ id: adminEnrolCode.id })
		.from(adminEnrolCode)
		.where(
			and(
				eq(adminEnrolCode.id, id),
				eq(adminEnrolCode.userId, lichessId),
				isNotNull(adminEnrolCode.usedAt)
			)
		)
		.get() !== undefined;

/** Unused, unexpired enrolment codes of an account (the CLI status). */
export const pendingEnrolCodes = (conn: Conn, lichessId: string, now: number): number =>
	conn
		.select({ n: sql<number>`count(*)` })
		.from(adminEnrolCode)
		.where(
			and(
				eq(adminEnrolCode.userId, lichessId),
				isNull(adminEnrolCode.usedAt),
				gt(adminEnrolCode.expiresAt, now)
			)
		)
		.get()?.n ?? 0;
