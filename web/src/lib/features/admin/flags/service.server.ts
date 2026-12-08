import { and, eq } from 'drizzle-orm';
import type { Db } from '#lib/server/db/connection.js';
import { userActor } from '#lib/server/db/ids.js';
import { flagReport, user } from '#lib/server/db/schema.js';
import { FALSE_POSITIVE } from '#lib/server/participation/followups.js';
import { audit } from '#lib/server/standings/audit.js';

export const CONFIRMED = 'confirmed';
export type FlagDecision = 'confirm' | 'dismiss';

export type FlagDecisionResult = { ok: true } | { ok: false; error: 'unknown_report' | 'not_open' };

/**
 * An admin's decision on a flag report: `confirm` keeps the exclusion, `dismiss` closes the report
 * as a false positive. Neither touches the account's `disabled` mark, which stays in force whatever
 * the report says. Compare-and-set on `open`, audited in the same transaction with the reason.
 */
export function decideFlagReport(
	db: Db,
	input: { reportId: string; decision: FlagDecision; reason: string },
	actor: string,
	now: number = Date.now()
): FlagDecisionResult {
	return db.transaction((tx): FlagDecisionResult => {
		const row = tx.select().from(flagReport).where(eq(flagReport.id, input.reportId)).get();
		if (!row) return { ok: false, error: 'unknown_report' };
		const status = input.decision === 'confirm' ? CONFIRMED : FALSE_POSITIVE;
		const done = tx
			.update(flagReport)
			.set({ status })
			.where(and(eq(flagReport.id, input.reportId), eq(flagReport.status, 'open')))
			.run();
		if (done.changes !== 1) return { ok: false, error: 'not_open' };
		const profile = tx.select().from(user).where(eq(user.id, row.userId)).get();
		audit(tx, {
			at: now,
			actor,
			action: input.decision === 'confirm' ? 'flag.confirm' : 'flag.dismiss',
			target: userActor(row.userId),
			payload: {
				seasonId: row.seasonId,
				reportId: row.id,
				reason: input.reason,
				accountDisabled: profile?.disabled === true
			}
		});
		return { ok: true };
	});
}
