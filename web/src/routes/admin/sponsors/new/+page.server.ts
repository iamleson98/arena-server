import { redirect } from '@sveltejs/kit';
import { adminHref } from '#lib/features/admin/format.js';
import {
	parseSponsorForm,
	sponsorFailure,
	storeUpload
} from '#lib/features/admin/sponsors/save.server.js';
import { requireAdmin } from '#lib/server/auth/roles.js';
import { adminPageLang } from '#lib/server/auth/stepup/page.js';
import { db } from '#lib/server/db/index.js';
import { userActor } from '#lib/server/db/ids.js';
import { SponsorError, createSponsor, listForAdmin } from '#lib/server/sponsors/index.js';
import type { Actions, PageServerLoad } from './$types';

export const prerender = false;

export const load: PageServerLoad = (event) => {
	requireAdmin(event, { stepUp: false });
	return {};
};

export const actions: Actions = {
	create: async (event) => {
		const user = requireAdmin(event, { stepUp: true });
		const lang = adminPageLang(event.url);
		const form = await event.request.formData();
		const parsed = parseSponsorForm(form, lang);
		if (!parsed.ok) return parsed.failure;
		const upload = await storeUpload(parsed.data.file, lang, parsed.values);
		if (!upload.ok) return upload.failure;
		const last = listForAdmin(db()).sponsors.reduce((max, s) => Math.max(max, s.sortOrder), -1);
		let id: string;
		try {
			({ id } = createSponsor(db(), userActor(user.id), {
				...parsed.data.fields,
				sortOrder: last + 1,
				logo: upload.stored && { hash: upload.stored.hash, ext: upload.stored.ext }
			}));
		} catch (error) {
			if (error instanceof SponsorError) return sponsorFailure(lang, error, parsed.values);
			throw error;
		}
		redirect(303, adminHref(`/admin/sponsors/${id}?saved=created`, lang));
	}
};
