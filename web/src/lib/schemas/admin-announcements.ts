import { z } from 'zod';
import { isIctLocal } from '#lib/features/admin/format.js';

/** Mirrors `ANNOUNCEMENT_TEXT_MAX` of `server/participation/announcements.ts`. */
export const ANNOUNCEMENT_TEXT_MAX = 500;

export type AnnouncementFormMessages = { text: string; window: string; windowOrder: string };

const windowField = (message: string) =>
	z
		.string()
		.refine((value) => value === '' || isIctLocal(value), message)
		.optional();

export const announcementSchema = (m: AnnouncementFormMessages) =>
	z
		.object({
			textVi: z.string().trim().min(1, m.text).max(ANNOUNCEMENT_TEXT_MAX, m.text),
			textEn: z.string().trim().min(1, m.text).max(ANNOUNCEMENT_TEXT_MAX, m.text),
			startsAt: windowField(m.window),
			endsAt: windowField(m.window),
			sendTeamPm: z.boolean()
		})
		.superRefine((value, ctx) => {
			const { startsAt = '', endsAt = '' } = value;
			if (startsAt !== '' && endsAt !== '' && endsAt <= startsAt) {
				ctx.addIssue({ code: 'custom', path: ['endsAt'], message: m.windowOrder });
			}
		});

export type AnnouncementFormValues = z.input<ReturnType<typeof announcementSchema>>;
