import { redirect } from '@sveltejs/kit';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import {
	confirmSchema,
	inviteFormSchema,
	seasonFormSchema,
	type SeasonFormValues
} from '#lib/schemas/admin-season.js';
import { db } from '#lib/server/db/index.js';
import { season } from '#lib/server/db/schema.js';
import {
	createInvite,
	createSeason,
	revokeInvite,
	updateSeason
} from '#lib/server/seasons/index.js';
import { suiParseFormData } from '#lib/sui/form/kit.js';
import { adminHref, ictLocalToUtcMs } from '../format.js';
import {
	actionActor,
	invalid,
	issuesFail,
	messagesFor,
	pageLang,
	refuse,
	type AdminEvent
} from './common.server.js';
import { inviteInput, patchFromValues, perfsOf } from './form.server.js';

type SeasonEvent = AdminEvent & { params: { id: string } };

/** The season of the route, or null (a refusal is returned by the caller). */
const seasonOf = (event: SeasonEvent) =>
	db().select().from(season).where(eq(season.id, event.params.id)).get() ?? null;

function readSeasonForm(values: SeasonFormValues) {
	const patch = patchFromValues(values);
	return {
		patch,
		startsAt: ictLocalToUtcMs(values.startsAt),
		endsAt: ictLocalToUtcMs(values.endsAt)
	};
}

/** Create a scheduled season; sends the admin to its page. */
export async function create(event: AdminEvent) {
	const actor = actionActor(event);
	const lang = pageLang(event);
	const parsed = suiParseFormData(
		seasonFormSchema(messagesFor(lang)),
		await event.request.formData()
	);
	if (!parsed.ok) return invalid(parsed.errors);
	const values = parsed.data;
	const { patch, startsAt, endsAt } = readSeasonForm(values);
	if (!patch.ok) return invalid({ [patch.field]: [messagesFor(lang).list] });
	if (startsAt === null || endsAt === null)
		return invalid({ startsAt: [messagesFor(lang).time] });
	const result = createSeason(
		db(),
		{
			name: values.name,
			perfs: perfsOf(values.perfs),
			startsAt,
			endsAt,
			registration: values.registration,
			...(values.rulesVersion === '' ? {} : { rulesVersion: values.rulesVersion }),
			config: patch.patch
		},
		actor
	);
	if (!result.ok) {
		return result.issues
			? issuesFail(lang, result.error, result.issues)
			: refuse(lang, result.error, 422);
	}
	redirect(303, adminHref(`/admin/seasons/${result.seasonId}`, lang));
}

/** Edit a season: everything while scheduled, only the name and a looser registration after. */
export async function update(event: SeasonEvent) {
	const actor = actionActor(event);
	const lang = pageLang(event);
	const row = seasonOf(event);
	if (!row) return refuse(lang, 'unknown_season', 404);
	const parsed = suiParseFormData(
		seasonFormSchema(messagesFor(lang)),
		await event.request.formData()
	);
	if (!parsed.ok) return invalid(parsed.errors);
	const values = parsed.data;
	const scheduled = row.status === 'scheduled';
	let patch: Parameters<typeof updateSeason>[2];
	if (scheduled) {
		const read = readSeasonForm(values);
		if (!read.patch.ok) return invalid({ [read.patch.field]: [messagesFor(lang).list] });
		if (read.startsAt === null || read.endsAt === null) {
			return invalid({ startsAt: [messagesFor(lang).time] });
		}
		patch = {
			name: values.name,
			perfs: perfsOf(values.perfs),
			startsAt: read.startsAt,
			endsAt: read.endsAt,
			registration: values.registration,
			...(values.rulesVersion === '' ? {} : { rulesVersion: values.rulesVersion }),
			config: read.patch.patch
		};
	} else {
		patch = { name: values.name, registration: values.registration };
	}
	const result = updateSeason(db(), row.id, patch, actor);
	if (!result.ok) {
		return result.issues
			? issuesFail(lang, result.error, result.issues)
			: refuse(lang, result.error, 422);
	}
	return { ok: true as const, changed: result.changed, fields: Object.keys(result.changes) };
}

/** Create an invitation: the code is in this response and nowhere else (only its hash is stored). */
export async function invite(event: SeasonEvent) {
	const actor = actionActor(event);
	const lang = pageLang(event);
	const parsed = suiParseFormData(
		inviteFormSchema(messagesFor(lang)),
		await event.request.formData()
	);
	if (!parsed.ok) return invalid(parsed.errors);
	const input = inviteInput(event.params.id, parsed.data.maxUses, parsed.data.expiresAt);
	if (!input) return invalid({ expiresAt: [messagesFor(lang).time] });
	const result = createInvite(db(), input, actor);
	if (!result.ok)
		return refuse(lang, result.error, result.error === 'unknown_season' ? 404 : 422);
	return { ok: true as const, inviteId: result.inviteId, code: result.code };
}

const RevokeForm = (m: ReturnType<typeof messagesFor>) =>
	z.object({ inviteId: z.string().min(1).max(64), ...confirmSchema({ reason: true }, m).shape });

/** Revoke an invitation with a reason (audited; seats already used stay used). */
export async function revoke(event: SeasonEvent) {
	const actor = actionActor(event);
	const lang = pageLang(event);
	const parsed = suiParseFormData(RevokeForm(messagesFor(lang)), await event.request.formData());
	if (!parsed.ok) return invalid(parsed.errors);
	const result = revokeInvite(db(), parsed.data.inviteId, actor, Date.now(), parsed.data.reason);
	if (!result.ok) return refuse(lang, result.error, 404);
	return { ok: true as const, changed: result.changed };
}
