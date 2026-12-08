import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { confirmShape } from '#lib/schemas/admin-season.js';
import { db } from '#lib/server/db/index.js';
import { season } from '#lib/server/db/schema.js';
import { approveParticipant, removeParticipant } from '#lib/server/participation/index.js';
import { disqualify, reinstateParticipant } from '#lib/server/standings/index.js';
import { suiParseFormData } from '#lib/sui/form/kit.js';
import {
	actionActor,
	freshCode,
	invalid,
	messagesFor,
	pageLang,
	refuse,
	type AdminEvent
} from '../seasons/common.server.js';

const UserId = z.coerce.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const Target = { seasonId: z.string().min(1).max(64), userId: UserId };

const ApproveForm = z.object(Target);

/** Approve one pending participant (approval mode). */
export async function approve(event: AdminEvent) {
	const actor = actionActor(event);
	const lang = pageLang(event);
	const parsed = suiParseFormData(ApproveForm, await event.request.formData());
	if (!parsed.ok) return invalid(parsed.errors);
	const result = approveParticipant(db(), parsed.data, actor);
	if (!result.ok) return refuse(lang, result.error);
	return { ok: true as const, changed: result.changed };
}

const BulkForm = z.object({
	seasonId: Target.seasonId,
	userId: z.array(UserId).min(1).max(200)
});

/** Approve every selected participant that is still pending. */
export async function bulkApprove(event: AdminEvent) {
	const actor = actionActor(event);
	const parsed = suiParseFormData(BulkForm, await event.request.formData());
	if (!parsed.ok) return invalid(parsed.errors);
	let approved = 0;
	let skipped = 0;
	for (const userId of new Set(parsed.data.userId)) {
		const result = approveParticipant(db(), { seasonId: parsed.data.seasonId, userId }, actor);
		if (result.ok && result.changed) approved += 1;
		else skipped += 1;
	}
	return { ok: true as const, approved, skipped };
}

const reasonOnly = (event: AdminEvent) =>
	z.object({ ...Target, ...confirmShape({ reason: true }, messagesFor(pageLang(event))) });

/** Remove a participant with a reason. */
export async function remove(event: AdminEvent) {
	const actor = actionActor(event);
	const lang = pageLang(event);
	const parsed = suiParseFormData(reasonOnly(event), await event.request.formData());
	if (!parsed.ok) return invalid(parsed.errors);
	const { seasonId, userId, reason } = parsed.data;
	const result = removeParticipant(db(), { seasonId, userId, reason: reason ?? '' }, actor);
	if (!result.ok) return refuse(lang, result.error);
	return { ok: true as const, changed: result.changed };
}

/**
 * Whether bringing somebody back needs the authenticator code: once the standings are frozen for
 * review a reinstatement moves the podium, so it is held to the same bar as a disqualification.
 * (After the final the service refuses it, whatever the code.)
 */
export function reinstateNeedsCode(seasonId: string): boolean {
	const row = db().select().from(season).where(eq(season.id, seasonId)).get();
	return row !== undefined && row.frozenAt !== null && row.status !== 'final';
}

/** Bring a removed or disqualified participant back, with a reason (and a code in review). */
export async function reinstate(event: AdminEvent) {
	const actor = actionActor(event);
	const lang = pageLang(event);
	const form = await event.request.formData();
	const needsCode = reinstateNeedsCode(String(form.get('seasonId') ?? ''));
	const parsed = suiParseFormData(
		z.object({
			...Target,
			...confirmShape({ reason: true, code: needsCode }, messagesFor(lang))
		}),
		form
	);
	if (!parsed.ok) return invalid(parsed.errors);
	if (needsCode) freshCode(event, form, 'season.reinstate');
	const { seasonId, userId, reason } = parsed.data;
	const result = reinstateParticipant(db(), seasonId, userId, reason ?? '', actor);
	if (!result.ok) return refuse(lang, result.error);
	return { ok: true as const, changed: result.changed };
}

/**
 * Disqualify with a reason: irreversible in effect (every tournament's ranks and points are
 * recomputed without the player), so it asks for a fresh authenticator code. Used by the
 * participants list and the review page.
 */
export async function disqualifyAction(event: AdminEvent) {
	const actor = actionActor(event);
	const lang = pageLang(event);
	const form = await event.request.formData();
	const parsed = suiParseFormData(
		z.object({ ...Target, ...confirmShape({ reason: true, code: true }, messagesFor(lang)) }),
		form
	);
	if (!parsed.ok) return invalid(parsed.errors);
	freshCode(event, form, 'season.disqualify');
	const { seasonId, userId, reason } = parsed.data;
	const result = disqualify(db(), seasonId, userId, reason ?? '', actor);
	if (!result.ok) return refuse(lang, result.error);
	return { ok: true as const, changed: result.changed };
}
