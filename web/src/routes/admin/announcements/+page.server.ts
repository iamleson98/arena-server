import { fail } from '@sveltejs/kit';
import {
	endAnnouncementNow,
	listAnnouncements
} from '#lib/features/admin/announcements/store.server.js';
import { ictLocalToUtcMs } from '#lib/features/admin/format.js';
import { translate, type Locale, type TranslationKey } from '#lib/i18n/index.js';
import { announcementSchema } from '#lib/schemas/admin-announcements.js';
import { requireAdmin } from '#lib/server/auth/roles.js';
import { adminPageLang } from '#lib/server/auth/stepup/page.js';
import { db } from '#lib/server/db/index.js';
import { createAnnouncement } from '#lib/server/participation/index.js';
import { readSyncConfig } from '#lib/server/sync/index.js';
import { suiParseFormData } from '#lib/sui/form/kit.js';
import type { Actions, PageServerLoad } from './$types';

export const prerender = false;

export const load: PageServerLoad = (event) => {
	requireAdmin(event, { stepUp: false });
	const now = Date.now();
	return {
		serverNow: now,
		announcements: listAnnouncements(db(), now),
		// a team message needs the Lichess team the portal runs (LICHESS_TEAM_ID); its id is not shown
		teamConfigured: readSyncConfig().teamId !== undefined
	};
};

const t = (lang: Locale, key: TranslationKey, params?: Record<string, string | number>) =>
	translate(lang, key, params);

export const actions: Actions = {
	create: async (event) => {
		const user = requireAdmin(event, { stepUp: true });
		const lang = adminPageLang(event.url);
		const parsed = suiParseFormData(
			announcementSchema({
				text: t(lang, 'admin.ann.err.text'),
				window: t(lang, 'admin.ann.err.window'),
				windowOrder: t(lang, 'admin.ann.err.window_order')
			}),
			await event.request.formData()
		);
		if (!parsed.ok) return fail(400, { errors: parsed.errors, values: parsed.values });
		const teamId = readSyncConfig().teamId;
		if (parsed.data.sendTeamPm && teamId === undefined) {
			return fail(400, {
				errors: { sendTeamPm: [t(lang, 'admin.ann.err.team_required')] },
				values: parsed.values
			});
		}
		const now = Date.now();
		const result = createAnnouncement(
			db(),
			{
				textVi: parsed.data.textVi,
				textEn: parsed.data.textEn,
				startsAt: parsed.data.startsAt
					? (ictLocalToUtcMs(parsed.data.startsAt) ?? undefined)
					: undefined,
				endsAt: parsed.data.endsAt ? ictLocalToUtcMs(parsed.data.endsAt) : null,
				sendTeamPm: parsed.data.sendTeamPm,
				teamId
			},
			user.lichessId,
			now
		);
		if (result.ok) return { ok: true, teamMessageQueued: result.outboxQueued };
		if (result.error === 'rate_limited') {
			return fail(429, {
				errors: {
					sendTeamPm: [
						t(lang, 'admin.ann.err.rate_limited', {
							minutes: Math.max(1, Math.ceil((result.retryAt - now) / 60_000))
						})
					]
				},
				values: parsed.values
			});
		}
		const key: Record<typeof result.error, [string, TranslationKey]> = {
			invalid_input: ['', 'admin.ann.err.invalid'],
			invalid_window: ['endsAt', 'admin.ann.err.invalid_window'],
			team_required: ['sendTeamPm', 'admin.ann.err.team_required']
		};
		const [path, message] = key[result.error];
		return fail(400, { errors: { [path]: [t(lang, message)] }, values: parsed.values });
	},

	end: async (event) => {
		const user = requireAdmin(event, { stepUp: true });
		const lang = adminPageLang(event.url);
		const form = await event.request.formData();
		const id = String(form.get('id') ?? '').slice(0, 64);
		if (!endAnnouncementNow(db(), user.lichessId, id, Date.now())) {
			return fail(400, { message: t(lang, 'admin.ann.err.not_active') });
		}
		return { ok: true };
	}
};
