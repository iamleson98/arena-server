import { error } from '@sveltejs/kit';
import {
	parseSponsorForm,
	sponsorFailure,
	storeUpload
} from '#lib/features/admin/sponsors/save.server.js';
import { requireAdmin } from '#lib/server/auth/roles.js';
import { adminPageLang } from '#lib/server/auth/stepup/page.js';
import { db } from '#lib/server/db/index.js';
import { userActor } from '#lib/server/db/ids.js';
import { SponsorError, listForAdmin, updateSponsor } from '#lib/server/sponsors/index.js';
import type { Actions, PageServerLoad } from './$types';

export const prerender = false;

export const load: PageServerLoad = (event) => {
	requireAdmin(event, { stepUp: false });
	const found = listForAdmin(db()).sponsors.find((s) => s.id === event.params.id);
	if (!found) error(404, 'Sponsor not found');
	return { sponsor: found };
};

export const actions: Actions = {
	save: async (event) => {
		const user = requireAdmin(event, { stepUp: true });
		const lang = adminPageLang(event.url);
		const form = await event.request.formData();
		const parsed = parseSponsorForm(form, lang);
		if (!parsed.ok) return parsed.failure;
		const upload = await storeUpload(parsed.data.file, lang, parsed.values);
		if (!upload.ok) return upload.failure;
		try {
			updateSponsor(db(), userActor(user.id), event.params.id, {
				...parsed.data.fields,
				...(upload.stored && { logo: { hash: upload.stored.hash, ext: upload.stored.ext } })
			});
		} catch (caught) {
			if (caught instanceof SponsorError) return sponsorFailure(lang, caught, parsed.values);
			throw caught;
		}
		return {
			ok: true,
			logo: upload.stored && {
				ext: upload.stored.ext,
				width: upload.stored.width,
				height: upload.stored.height
			}
		};
	}
};
