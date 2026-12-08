import { z } from 'zod';
import { confirmShape } from '#lib/schemas/admin-season.js';
import { db } from '#lib/server/db/index.js';
import { organizerContext } from '#lib/server/organizer/context.js';
import {
	createSeasonTournament,
	driveIntent,
	refreshAllowList,
	terminateTournament,
	type ValidatedPlan
} from '#lib/server/organizer/index.js';
import { getIntent } from '#lib/server/organizer/store.js';
import { audit } from '#lib/server/standings/audit.js';
import { suiParseFormData } from '#lib/sui/form/kit.js';
import {
	actionActor,
	ENGINE_OFF,
	freshCode,
	invalid,
	messagesFor,
	pageLang,
	refuse,
	resultOf,
	type AdminEvent
} from '../seasons/common.server.js';

const IntentForm = z.object({ intentId: z.string().min(1).max(64) });

/**
 * Tries a creation again. One that is still `planned` or `sent` is driven on; one that Lichess
 * refused (`failed`) is sent again as a NEW intent with its own key (the failed one stays as the
 * record), once per failed intent.
 */
export async function retry(event: AdminEvent) {
	const actor = actionActor(event);
	const lang = pageLang(event);
	const parsed = suiParseFormData(IntentForm, await event.request.formData());
	if (!parsed.ok) return invalid(parsed.errors);
	const context = organizerContext();
	if (!context.ok) return { ok: true as const, result: ENGINE_OFF };
	const intent = getIntent(db(), parsed.data.intentId);
	if (!intent || !intent.seasonId) return refuse(lang, 'unknown_intent', 404);
	if (intent.status === 'planned' || intent.status === 'sent') {
		return { ok: true as const, result: resultOf(await driveIntent(context.ctx, intent.id)) };
	}
	const plan = (intent.payload as { plan?: ValidatedPlan }).plan;
	if (intent.status !== 'failed' || !plan) return refuse(lang, 'not_retryable');
	const outcome = await createSeasonTournament(
		context.ctx,
		{ seasonId: intent.seasonId, spec: plan.spec, idempotencyKey: `retry:${intent.id}` },
		actor
	);
	return { ok: true as const, result: resultOf(outcome) };
}

const LichessForm = z.object({ lichessId: z.string().min(1).max(32) });

/** Re-send the allow-list of a tournament that has not started, from the active participants. */
export async function refresh(event: AdminEvent) {
	const actor = actionActor(event);
	const parsed = suiParseFormData(LichessForm, await event.request.formData());
	if (!parsed.ok) return invalid(parsed.errors);
	const context = organizerContext();
	if (!context.ok) return { ok: true as const, result: ENGINE_OFF };
	return {
		ok: true as const,
		result: resultOf(await refreshAllowList(context.ctx, parsed.data.lichessId, actor))
	};
}

/**
 * Terminate a tournament on Lichess (irreversible there: a fresh authenticator code). The reason is audited first (`tournament.terminate_requested`),
 * then the organizer's own intent and audit rows record what Lichess answered.
 */
export async function terminate(event: AdminEvent) {
	const actor = actionActor(event);
	const lang = pageLang(event);
	const form = await event.request.formData();
	const parsed = suiParseFormData(
		z.object({
			...LichessForm.shape,
			...confirmShape({ reason: true, code: true }, messagesFor(lang))
		}),
		form
	);
	if (!parsed.ok) return invalid(parsed.errors);
	freshCode(event, form, 'tournament.terminate');
	const context = organizerContext();
	if (!context.ok) return { ok: true as const, result: ENGINE_OFF };
	audit(db(), {
		at: Date.now(),
		actor,
		action: 'tournament.terminate_requested',
		target: parsed.data.lichessId,
		payload: { lichessId: parsed.data.lichessId, reason: parsed.data.reason }
	});
	return {
		ok: true as const,
		result: resultOf(await terminateTournament(context.ctx, parsed.data.lichessId, actor))
	};
}
