import { z } from 'zod';

/** The longest appeal the server stores (mirrors `APPEAL_TEXT_MAX` of the participation service). */
export const APPEAL_MAX_CHARS = 2000;

/** An invitation code is URL-safe text (base64url); only the shape is checked in the browser. */
export const INVITE_CODE_PATTERN = /^[A-Za-z0-9_-]{8,128}$/;

export const isInviteCodeShape = (code: string): boolean => INVITE_CODE_PATTERN.test(code);

export type JoinMessages = { accept: string; invite: string };

/** Join: the rules box ticked, the version that was shown, and an optional invitation code. */
export const joinSchema = (messages: JoinMessages) =>
	z.object({
		acceptRules: z.boolean().refine((accepted) => accepted, { error: messages.accept }),
		rulesVersion: z.string().trim().min(1).max(64),
		inviteCode: z.union([
			z.literal(''),
			z.string().trim().regex(INVITE_CODE_PATTERN, messages.invite)
		])
	});

export type AppealMessages = { required: string; tooLong: string };

export const appealSchema = (messages: AppealMessages) =>
	z.object({
		text: z.string().trim().min(1, messages.required).max(APPEAL_MAX_CHARS, messages.tooLong)
	});

export const withdrawSchema = z.object({ appealId: z.string().trim().min(1).max(64) });

export const leaveSchema = z.object({ confirm: z.literal(true) });
