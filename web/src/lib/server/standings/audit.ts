import { createHash } from 'node:crypto';
import { desc } from 'drizzle-orm';
import { auditLog } from '../db/schema.ts';
import type { Conn } from '../sync/state.ts';

/** `prev_hash` of the first row; the `audit_log_chain` trigger enforces it. */
export const GENESIS_HASH = '0'.repeat(64);

export interface AuditEntry {
	at: number;
	actor: string;
	action: string;
	target?: string | null;
	payload?: Record<string, unknown>;
}

/** JSON with sorted object keys, so a row always hashes to the same text. */
export function canonicalJson(value: unknown): string {
	if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
	if (value !== null && typeof value === 'object') {
		const entries = Object.entries(value as Record<string, unknown>)
			.filter(([, v]) => v !== undefined)
			.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
		return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
	}
	return JSON.stringify(value) ?? 'null';
}

/** `hash = sha256(prev_hash || canonical({at, actor, action, target, payload}))`. */
export function auditHash(prevHash: string, entry: AuditEntry): string {
	const row = canonicalJson({
		at: entry.at,
		actor: entry.actor,
		action: entry.action,
		target: entry.target ?? null,
		payload: entry.payload ?? {}
	});
	return createHash('sha256')
		.update(prevHash + row)
		.digest('hex');
}

/**
 * Appends one audit row: `hash = sha256(prev_hash || canonical row)`. Call it inside the transaction
 * of the action it records, so the entry exists exactly when the action committed.
 */
export function audit(conn: Conn, entry: AuditEntry): { seq: number; hash: string } {
	const last = conn
		.select({ hash: auditLog.hash })
		.from(auditLog)
		.orderBy(desc(auditLog.seq))
		.limit(1)
		.get();
	const prevHash = last?.hash ?? GENESIS_HASH;
	const row = {
		at: entry.at,
		actor: entry.actor,
		action: entry.action,
		target: entry.target ?? null,
		payload: entry.payload ?? {}
	};
	const hash = auditHash(prevHash, row);
	const inserted = conn
		.insert(auditLog)
		.values({ ...row, prevHash, hash })
		.returning({ seq: auditLog.seq })
		.get();
	return { seq: inserted.seq, hash };
}
