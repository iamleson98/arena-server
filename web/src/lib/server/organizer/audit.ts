import { createHash } from 'node:crypto';
import { desc } from 'drizzle-orm';
import { auditLog } from '../db/schema.ts';
import type { Conn } from '../sync/state.ts';

export const AUDIT_GENESIS = '0'.repeat(64);

export interface AuditEntry {
	at: number;
	actor: string;
	action: string;
	target?: string;
	payload: Record<string, unknown>;
}

/** Stable JSON: object keys sorted, so a hash does not depend on insertion order. */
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
		payload: entry.payload
	});
	return createHash('sha256').update(prevHash).update(row).digest('hex');
}

/**
 * Appends one hash-chained row; call it inside the transaction of the change it records. There
 * was no shared audit helper when the organizer actions were written, so the chain format
 * (see `auditHash`) is defined here; the `audit_log_chain` trigger enforces the link.
 */
export function appendAudit(conn: Conn, entry: AuditEntry): void {
	const last = conn
		.select({ hash: auditLog.hash })
		.from(auditLog)
		.orderBy(desc(auditLog.seq))
		.limit(1)
		.get();
	const prevHash = last?.hash ?? AUDIT_GENESIS;
	conn.insert(auditLog)
		.values({
			at: entry.at,
			actor: entry.actor,
			action: entry.action,
			target: entry.target ?? null,
			payload: entry.payload,
			prevHash,
			hash: auditHash(prevHash, entry)
		})
		.run();
}
