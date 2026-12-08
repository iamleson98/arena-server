import { z } from 'zod';
import { flagDecisionSchema } from '#lib/schemas/admin-season.js';
import { db } from '#lib/server/db/index.js';
import { suiParseFormData } from '#lib/sui/form/kit.js';
import {
	actionActor,
	invalid,
	messagesFor,
	pageLang,
	refuse,
	type AdminEvent
} from '../seasons/common.server.js';
import { decideFlagReport, type FlagDecision } from './service.server.js';

const decision = (kind: FlagDecision) => async (event: AdminEvent) => {
	const actor = actionActor(event);
	const lang = pageLang(event);
	const parsed = suiParseFormData(
		z.object({
			reportId: z.string().min(1).max(200),
			...flagDecisionSchema(messagesFor(lang)).shape
		}),
		await event.request.formData()
	);
	if (!parsed.ok) return invalid(parsed.errors);
	const result = decideFlagReport(
		db(),
		{ reportId: parsed.data.reportId, decision: kind, reason: parsed.data.reason },
		actor
	);
	if (!result.ok) return refuse(lang, result.error);
	return { ok: true as const, decision: kind };
};

/** Confirm a report: the exclusion stays (Lichess's flag binds us either way). */
export const confirm = decision('confirm');
/** Dismiss one of our reports as a false positive; Lichess's own marks stay binding. */
export const dismiss = decision('dismiss');
