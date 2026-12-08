import { fail } from '@sveltejs/kit';
import { desc } from 'drizzle-orm';
import { ictLocalToUtcMs } from '#lib/features/admin/format.js';
import { translate, type Locale, type TranslationKey } from '#lib/i18n/index.js';
import { publishRulesSchema } from '#lib/schemas/admin-rules.js';
import { requireAdmin } from '#lib/server/auth/roles.js';
import { adminPageLang } from '#lib/server/auth/stepup/page.js';
import { db } from '#lib/server/db/index.js';
import { userActor } from '#lib/server/db/ids.js';
import { rulesVersion } from '#lib/server/db/schema.js';
import { publishRulesVersion, versionNumber } from '#lib/server/participation/index.js';
import { suiParseFormData } from '#lib/sui/form/kit.js';
import type { Actions, PageServerLoad } from './$types';

export const prerender = false;

export const load: PageServerLoad = (event) => {
	requireAdmin(event, { stepUp: false });
	const rows = db()
		.select()
		.from(rulesVersion)
		.orderBy(desc(rulesVersion.effectiveAt))
		.all()
		.sort(
			(a, b) =>
				b.effectiveAt - a.effectiveAt || versionNumber(b.version) - versionNumber(a.version)
		);
	const now = Date.now();
	const inForce = rows.find((row) => row.effectiveAt <= now)?.version ?? null;
	// the newest version's text seeds the editor; the list carries no text
	const latest = rows[0] ?? null;
	return {
		serverNow: now,
		inForce,
		versions: rows.map((row) => ({
			version: row.version,
			effectiveAt: row.effectiveAt,
			material: row.material,
			changelog: row.changelog
		})),
		draft: latest
			? { textVi: latest.textVi, textEn: latest.textEn }
			: { textVi: '', textEn: '' }
	};
};

const t = (lang: Locale, key: TranslationKey) => translate(lang, key);

export const actions: Actions = {
	publish: async (event) => {
		const user = requireAdmin(event, { stepUp: true });
		const lang = adminPageLang(event.url);
		const parsed = suiParseFormData(
			publishRulesSchema({
				text: t(lang, 'admin.rules.err.text'),
				changelog: t(lang, 'admin.rules.err.changelog'),
				changelogRequired: t(lang, 'admin.rules.err.changelog_required'),
				effectiveAt: t(lang, 'admin.rules.err.effectiveAt')
			}),
			await event.request.formData()
		);
		if (!parsed.ok) return fail(400, { errors: parsed.errors, values: parsed.values });
		const now = Date.now();
		const effectiveAt = parsed.data.effectiveAt
			? ictLocalToUtcMs(parsed.data.effectiveAt)
			: now;
		const result = publishRulesVersion(
			db(),
			{
				textVi: parsed.data.textVi,
				textEn: parsed.data.textEn,
				changelog: parsed.data.changelog,
				effectiveAt: effectiveAt ?? now,
				material: parsed.data.material
			},
			userActor(user.id),
			now
		);
		if (result.ok) return { ok: true, version: result.version };
		// rules are prospective only: a version can never reach back, so history stays as published
		const field: Record<typeof result.error, [string, TranslationKey]> = {
			invalid_input: ['', 'admin.rules.err.invalid'],
			backdated: ['effectiveAt', 'admin.rules.err.backdated'],
			older_than_current: ['effectiveAt', 'admin.rules.err.older_than_current'],
			changelog_required: ['changelog', 'admin.rules.err.changelog_required']
		};
		const [path, key] = field[result.error];
		return fail(400, { errors: { [path]: [t(lang, key)] }, values: parsed.values });
	}
};
