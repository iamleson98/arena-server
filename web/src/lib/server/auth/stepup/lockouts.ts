import { and, eq, gte, sql } from 'drizzle-orm';
import { adminTotp, auditLog } from '../../db/schema.ts';
import type { Conn } from '../../sync/state.ts';

export const LOCKOUT_ACTION = 'admin.stepup.lockout';
/** This many lockouts within the window keep the account locked until `portal admin reset`. */
export const MAX_LOCKOUTS = 3;
export const LOCKOUT_WINDOW_MS = 24 * 3_600_000;
/** `locked_until` of an account that only the CLI can unlock (the largest JS date). */
export const PERMANENT_LOCK = 8_640_000_000_000_000;

/**
 * Lockouts of an account since `since`, from the audit log (no schema change needed). A reset
 * is a fresh start: only lockouts after the account's last `admin.reset` count.
 */
export function lockoutsSince(conn: Conn, lichessId: string, since: number): number {
	const reset = conn
		.select({ at: sql<number | null>`max(${auditLog.at})` })
		.from(auditLog)
		.where(and(eq(auditLog.action, 'admin.reset'), eq(auditLog.target, lichessId)))
		.get();
	const from = Math.max(since, reset?.at ?? 0);
	return (
		conn
			.select({ n: sql<number>`count(*)` })
			.from(auditLog)
			.where(
				and(
					eq(auditLog.action, LOCKOUT_ACTION),
					eq(auditLog.actor, lichessId),
					gte(auditLog.at, from)
				)
			)
			.get()?.n ?? 0
	);
}

export type LockoutSummary = {
	since: number;
	total: number;
	accounts: { lichessId: string; lockouts: number; lastAt: number; permanent: boolean }[];
};

/**
 * Who was locked out since `since`: for the daily off-box mail hook and the console (an attacker
 * guessing codes on a stolen session shows up here, and a locked admin has to be reset by hand).
 * Reads only: nothing secret is in the audit payloads.
 */
export function lockoutSummary(conn: Conn, since: number): LockoutSummary {
	const rows = conn
		.select({ actor: auditLog.actor, at: auditLog.at })
		.from(auditLog)
		.where(and(eq(auditLog.action, LOCKOUT_ACTION), gte(auditLog.at, since)))
		.orderBy(auditLog.seq)
		.all();
	const byAccount = new Map<string, { lockouts: number; lastAt: number }>();
	for (const row of rows) {
		const seen = byAccount.get(row.actor);
		byAccount.set(row.actor, { lockouts: (seen?.lockouts ?? 0) + 1, lastAt: row.at });
	}
	const permanent = new Set(
		conn
			.select({ userId: adminTotp.userId })
			.from(adminTotp)
			.where(gte(adminTotp.lockedUntil, PERMANENT_LOCK))
			.all()
			.map((row) => row.userId)
	);
	return {
		since,
		total: rows.length,
		accounts: [...byAccount].map(([lichessId, seen]) => ({
			lichessId,
			...seen,
			permanent: permanent.has(lichessId)
		}))
	};
}
