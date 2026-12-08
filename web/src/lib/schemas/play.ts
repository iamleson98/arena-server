import { z } from 'zod';

export type RulesAcceptMessages = { accept: string };

/** Accepting the rules in force to play (`/play/rules`): the box ticked and the version shown. */
export const rulesAcceptSchema = (messages: RulesAcceptMessages) =>
	z.object({
		acceptRules: z.boolean().refine((accepted) => accepted, { error: messages.accept }),
		rulesVersion: z.string().trim().min(1).max(64)
	});
