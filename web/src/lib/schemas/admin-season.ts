import { z } from 'zod';
import { isIctLocal } from '#lib/features/admin/format.js';

// Forms of the season console (seasons, participants, appeals, flags, review). The
// browser validates with these schemas and the actions parse the same ones, so a rule lives once.

/** The sentences a failed field says, in the page's language. */
export interface AdminSeasonMessages {
	required: string;
	number: string;
	time: string;
	list: string;
	reason: string;
	code: string;
	understood: string;
}

export const REASON_MIN = 3;
export const REASON_MAX = 500;
export const REPLY_MAX = 2000;
export const FRESH_CODE = /^\d{6}$/;

const reasonField = (m: AdminSeasonMessages) =>
	z.string({ error: m.reason }).trim().min(REASON_MIN, m.reason).max(REASON_MAX, m.reason);
const codeField = (m: AdminSeasonMessages) =>
	z
		.string({ error: m.code })
		.refine((value) => FRESH_CODE.test(value.replace(/\s+/g, '')), m.code);

/** What a destructive action asks of the admin: a reason, the authenticator code, an acknowledgement. */
export interface ConfirmFields {
	reason?: boolean;
	code?: boolean;
	understood?: boolean;
}

/**
 * The shape of a confirmation dialog's form: the fields it asks are required, the others are
 * optional so one shape types every dialog.
 */
export const confirmShape = (fields: ConfirmFields, m: AdminSeasonMessages) => ({
	reason: fields.reason ? reasonField(m) : z.string().optional(),
	stepUpCode: fields.code ? codeField(m) : z.string().optional(),
	understood: fields.understood
		? z.literal(true, { error: m.understood })
		: z.boolean().optional()
});

export const confirmSchema = (fields: ConfirmFields, m: AdminSeasonMessages) =>
	z.object(confirmShape(fields, m));

const text = (m: AdminSeasonMessages, max = 200) =>
	z.string({ error: m.required }).trim().min(1, m.required).max(max);
const num = (m: AdminSeasonMessages) => z.number({ error: m.number });
const int = (m: AdminSeasonMessages) => num(m).int(m.number);
const moment = (m: AdminSeasonMessages) => z.string().refine(isIctLocal, m.time);

/** One season, as the console edits it: plain fields (days, hours, minutes) the server maps onto the stored config. */
export const seasonFormSchema = (m: AdminSeasonMessages) =>
	z.object({
		name: text(m, 80),
		perfs: z.string().trim().min(1, m.required).max(120),
		registration: z.enum(['open', 'approval', 'invite_only']),
		rulesVersion: z.string().trim().max(64),
		startsAt: moment(m),
		endsAt: moment(m),

		pointsTable: z.string().trim().min(1, m.required).max(200),
		participationPoints: int(m),
		bestN: int(m),
		fieldScaleK: int(m),
		minField: int(m),
		swissMultiplier: num(m),
		arenaWeight: num(m),
		weeklyCap: int(m),
		minCountedTournaments: int(m),

		requireRulesAccepted: z.boolean(),
		finalMonthRequired: z.boolean(),
		finalMonthWindowDays: num(m),

		reviewHoldDays: num(m),
		closingCapHours: num(m)
	});
export type SeasonFormValues = z.infer<ReturnType<typeof seasonFormSchema>>;

/** An invitation: how many people may use it and until when (empty = no limit). */
export const inviteFormSchema = (m: AdminSeasonMessages) =>
	z.object({
		maxUses: z
			.number({ error: m.number })
			.int(m.number)
			.min(1, m.number)
			.max(100_000, m.number)
			.optional(),
		expiresAt: z.union([z.literal(''), moment(m)])
	});

export const decideAppealSchema = (m: AdminSeasonMessages) =>
	z.object({
		decision: z.enum(['accept', 'reject']),
		reply: z.string().trim().min(1, m.required).max(REPLY_MAX, m.required)
	});

export const flagDecisionSchema = (m: AdminSeasonMessages) => z.object({ reason: reasonField(m) });

/** The playoff result: every tied player, best first, comma separated user ids. */
export const tieFormSchema = (m: AdminSeasonMessages) =>
	z.object({
		kind: z.enum(['playoff', 'shared']),
		order: z
			.string()
			.trim()
			.max(400)
			.regex(/^(\d{1,15}(\s*,\s*\d{1,15})*)?$/, m.list),
		note: reasonField(m)
	});

export const awardFormSchema = (m: AdminSeasonMessages) =>
	z.object({
		userId: z
			.string({ error: m.number })
			.regex(/^[1-9]\d{0,14}$/, m.number)
			.transform(Number),
		rank: z.enum(['1', '2', '3']),
		shared: z.boolean(),
		reason: reasonField(m),
		stepUpCode: codeField(m)
	});
