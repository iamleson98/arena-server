import { auditAdminAuth } from '../stepup/audit.ts';
import type { Conn } from '../../sync/state.ts';
import type { Env } from '../config.ts';
import { accessGateSettings } from './settings.ts';

/**
 * At boot: when the Access gate is switched off for a window (`ADMIN_ACCESS_GATE_OFF_UNTIL`),
 * the hash-chained audit log says so, with the end of the window. Returns whether a row was
 * written. A process that cannot write it must not start (the caller lets the error through).
 */
export function auditAccessGateOff(conn: Conn, env: Env, now: number): boolean {
	const settings = accessGateSettings(env, now);
	if (settings.mode !== 'off' || settings.reason !== 'temporary') return false;
	auditAdminAuth(conn, {
		at: now,
		actor: 'system',
		action: 'admin.access_gate.off',
		payload: { until: settings.until, untilIso: new Date(settings.until).toISOString() }
	});
	return true;
}
