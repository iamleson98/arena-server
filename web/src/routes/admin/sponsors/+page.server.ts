import { fail } from '@sveltejs/kit';
import { readReason } from '#lib/features/admin/audit.server.js';
import { sponsorFailure } from '#lib/features/admin/sponsors/save.server.js';
import { translate } from '#lib/i18n/index.js';
import { requireAdmin } from '#lib/server/auth/roles.js';
import { adminPageLang } from '#lib/server/auth/stepup/page.js';
import { db } from '#lib/server/db/index.js';
import { userActor } from '#lib/server/db/ids.js';
import {
	SponsorError,
	deleteSponsor,
	listForAdmin,
	reorder,
	setActive
} from '#lib/server/sponsors/index.js';
import type { Actions, PageServerLoad } from './$types';

export const prerender = false;

export const load: PageServerLoad = (event) => {
	requireAdmin(event, { stepUp: false });
	const now = Date.now();
	return { serverNow: now, ...listForAdmin(db(), now) };
};

const idOf = (form: FormData): string => {
	const raw = form.get('id');
	return typeof raw === 'string' ? raw.slice(0, 64) : '';
};

// Every action starts with the step-up check and never catches it: the thrown error is what
// `adminEnhance` turns into the step-up dialog.
export const actions: Actions = {
	visibility: async (event) => {
		const user = requireAdmin(event, { stepUp: true });
		const lang = adminPageLang(event.url);
		const form = await event.request.formData();
		try {
			setActive(db(), userActor(user.id), idOf(form), form.get('active') === 'true');
		} catch (error) {
			if (error instanceof SponsorError) return sponsorFailure(lang, error);
			throw error;
		}
		return { ok: true };
	},

	delete: async (event) => {
		const user = requireAdmin(event, { stepUp: true });
		const lang = adminPageLang(event.url);
		const form = await event.request.formData();
		const reason = readReason(form);
		if (reason === '') {
			return fail(400, { message: translate(lang, 'admin.ui.reasonRequired') });
		}
		const id = idOf(form);
		try {
			deleteSponsor(db(), userActor(user.id), id, { reason });
		} catch (error) {
			if (error instanceof SponsorError) return sponsorFailure(lang, error);
			throw error;
		}
		return { ok: true };
	},

	reorder: async (event) => {
		const user = requireAdmin(event, { stepUp: true });
		const lang = adminPageLang(event.url);
		const form = await event.request.formData();
		const order = String(form.get('order') ?? '')
			.split(',')
			.filter((id) => id !== '');
		try {
			reorder(db(), userActor(user.id), order);
		} catch (error) {
			if (error instanceof SponsorError) return sponsorFailure(lang, error);
			throw error;
		}
		return { ok: true };
	}
};
