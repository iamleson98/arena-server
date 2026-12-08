import { z } from 'zod';

/** One schema for the browser (live) and the action (authoritative). The message is localised by the caller. */
export const stepUpCodeSchema = (message: string) =>
	z.object({
		code: z
			.string()
			.trim()
			.regex(/^\d{3} ?\d{3}$/, message)
	});

/** The one-time code printed by `portal admin enrol`: 32 base32 characters, dashes and spaces optional. */
export const enrolCodeSchema = (message: string) =>
	z.object({
		code: z
			.string()
			.trim()
			.regex(/^[A-Za-z2-7]{4}(?:[ -]?[A-Za-z2-7]{4}){7}$/, message)
	});
