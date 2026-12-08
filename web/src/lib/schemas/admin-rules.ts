import { z } from 'zod';
import { isIctLocal } from '#lib/features/admin/format.js';

/** Mirrors `PublishRulesInput` of `server/participation/rules.ts`. */
export const RULES_TEXT_MAX = 200_000;
export const CHANGELOG_MAX = 2000;

export type RulesFormMessages = {
	text: string;
	changelog: string;
	changelogRequired: string;
	effectiveAt: string;
};

export const publishRulesSchema = (m: RulesFormMessages) =>
	z
		.object({
			textVi: z.string().trim().min(1, m.text).max(RULES_TEXT_MAX, m.text),
			textEn: z.string().trim().min(1, m.text).max(RULES_TEXT_MAX, m.text),
			changelog: z.string().trim().max(CHANGELOG_MAX, m.changelog),
			/** An ICT wall clock, or nothing for "now". */
			effectiveAt: z
				.string()
				.refine((value) => value === '' || isIctLocal(value), m.effectiveAt)
				.optional(),
			material: z.boolean()
		})
		.superRefine((value, ctx) => {
			if (value.material && value.changelog.trim() === '') {
				ctx.addIssue({ code: 'custom', path: ['changelog'], message: m.changelogRequired });
			}
		});

export type RulesFormValues = z.input<ReturnType<typeof publishRulesSchema>>;
