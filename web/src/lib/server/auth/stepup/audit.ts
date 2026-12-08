import { audit } from '../../standings/audit.ts';
import type { Conn } from '../../sync/state.ts';

/** Every admin-authentication outcome that is written to the hash-chained audit log. */
export type AdminAuthAction =
	| 'admin.enrol.code_issued'
	| 'admin.enrol.begin'
	| 'admin.enrol.refused'
	| 'admin.enrol.failure'
	| 'admin.enrol.complete'
	| 'admin.stepup.success'
	| 'admin.stepup.failure'
	| 'admin.stepup.lockout'
	| 'admin.stepup.blocked'
	| 'admin.stepup.refused'
	| 'admin.code.success'
	| 'admin.access_gate.off'
	| 'admin.reset';

/**
 * Appends to the shared hash chain (`standings/audit.ts`) inside the caller's transaction. The
 * payload carries reasons and counters only: never a code, a secret, a token or a session id.
 * `accessEmail` is the Cloudflare Access identity of the request (`null` when the gate is off).
 */
export function auditAdminAuth(
	conn: Conn,
	entry: {
		at: number;
		actor: string;
		action: AdminAuthAction;
		target?: string;
		accessEmail?: string | null;
		payload?: Record<string, unknown>;
	}
): void {
	audit(conn, {
		at: entry.at,
		actor: entry.actor,
		action: entry.action,
		target: entry.target ?? null,
		payload: {
			...entry.payload,
			...(entry.accessEmail === undefined ? {} : { accessEmail: entry.accessEmail })
		}
	});
}
