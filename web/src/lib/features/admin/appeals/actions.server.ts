import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { confirmShape, decideAppealSchema } from '#lib/schemas/admin-season.js';
import { db } from '#lib/server/db/index.js';
import { appeal, season } from '#lib/server/db/schema.js';
import { applyAppealFollowUp } from '#lib/server/participation/followups.js';
import { decideAppeal, listAppeals } from '#lib/server/participation/index.js';
import { suiParseFormData } from '#lib/sui/form/kit.js';
import { followUpOf, type LichessFollowUp } from '../participants/actions.server.js';
import {
	actionActor,
	freshCode,
	invalid,
	messagesFor,
	pageLang,
	refuse,
	type AdminEvent
} from '../seasons/common.server.js';
import { appealContexts, expectedFollowUp, podiumDiff } from './context.server.js';

const AppealId = z.string().min(1).max(64);

/** Decide an open appeal with a written reply. Accepting proposes a follow-up: it is confirmed separately. */
export async function decide(event: AdminEvent) {
	const actor = actionActor(event);
	const lang = pageLang(event);
	const parsed = suiParseFormData(
		z.object({ appealId: AppealId, ...decideAppealSchema(messagesFor(lang)).shape }),
		await event.request.formData()
	);
	if (!parsed.ok) return invalid(parsed.errors);
	const result = decideAppeal(db(), parsed.data, actor);
	if (!result.ok) return refuse(lang, result.error);
	return { ok: true as const, followUp: result.followUp?.type ?? null };
}

/**
 * Applies the follow-up of an ACCEPTED appeal after the admin confirmed it on its own. The type
 * is recomputed from the current state (never trusted from the form). Nothing is applied once the
 * season is final. A reinstatement while the standings are frozen for review needs a fresh
 * authenticator code. The `appeal.follow_up` marker is written in the same transaction as the
 * change, only if there is none yet, so a double submit applies it once; the allow-lists reach
 * Lichess afterwards, and the podium before and after is reported.
 */
export async function followUp(event: AdminEvent) {
	const actor = actionActor(event);
	const lang = pageLang(event);
	const form = await event.request.formData();
	const appealId = String(form.get('appealId') ?? '');
	const row = db().select().from(appeal).where(eq(appeal.id, appealId)).get();
	if (!row) return refuse(lang, 'unknown_appeal', 404);
	const seasonRow = db().select().from(season).where(eq(season.id, row.seasonId)).get();
	if (seasonRow?.status === 'final') return refuse(lang, 'season_final');
	if (row.status !== 'accepted') return refuse(lang, 'not_accepted');
	const [context] = appealContexts(
		db(),
		listAppeals(db(), row.seasonId).filter((a) => a.id === row.id)
	);
	if (!context || context.proposal === null) return refuse(lang, 'followup_done');
	const type = expectedFollowUp(db(), row.seasonId, row.userId);
	if (type !== String(form.get('type') ?? '')) return refuse(lang, 'followup_changed');
	const needsCode = type === 'reinstate_participant' && seasonRow?.frozenAt != null;
	const parsed = suiParseFormData(
		z.object({
			appealId: AppealId,
			type: z.string().max(40),
			...confirmShape({ code: needsCode }, messagesFor(lang))
		}),
		form
	);
	if (!parsed.ok) return invalid(parsed.errors);
	if (needsCode) freshCode(event, form, 'appeal.follow_up');
	const before = podiumDiff(db(), row.seasonId, row.userId, false);
	const applied = applyAppealFollowUp(
		db(),
		{ type, seasonId: row.seasonId, userId: row.userId },
		actor,
		Date.now(),
		row.id
	);
	if (!applied.ok) {
		return refuse(lang, applied.error === 'already_applied' ? 'followup_done' : applied.error);
	}
	let lichess: LichessFollowUp | null = null;
	if (applied.type === 'reinstate_participant') {
		lichess = await followUpOf(actor, {
			kickIntentId: null,
			refreshAllowList: applied.refreshAllowList
		});
	}
	const after = podiumDiff(db(), row.seasonId, row.userId, false);
	return {
		ok: true as const,
		type,
		changed: applied.type === 'reinstate_participant' ? applied.changed : false,
		closedReports: applied.type === 'clear_flag' ? applied.closedReports : 0,
		lichessFlagStays: applied.type === 'review_standing' ? false : applied.lichessFlagStays,
		podium: { before: before?.before ?? null, after: after?.after ?? null },
		lichess
	};
}
