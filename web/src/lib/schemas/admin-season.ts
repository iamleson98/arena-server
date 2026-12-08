import { z } from 'zod';
import { isIctLocal } from '#lib/features/admin/format.js';

// Forms of the season console (seasons, participants, tournaments, appeals, flags, review). The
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
const clock = (m: AdminSeasonMessages) => z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, m.time);

export const WEEKDAYS = [0, 1, 2, 3, 4, 5, 6] as const;

/** One season, as the console edits it: plain fields (days, hours, minutes) the server maps onto the stored config. */
export const seasonFormSchema = (m: AdminSeasonMessages) =>
	z.object({
		name: text(m, 80),
		perfs: z.string().trim().min(1, m.required).max(120),
		teamId: text(m, 64),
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

		minAccountAgeDays: num(m),
		minRatedGames: int(m),
		requireRulesAccepted: z.boolean(),
		finalMonthRequired: z.boolean(),
		finalMonthWindowDays: num(m),

		reviewHoldDays: num(m),
		closingCapHours: num(m),
		berserkable: z.boolean(),
		bands: z.string().trim().min(1, m.required).max(600),

		arenaEnabled: z.boolean(),
		arenaName: z.string().trim().max(24),
		arenaDay0: z.boolean(),
		arenaDay1: z.boolean(),
		arenaDay2: z.boolean(),
		arenaDay3: z.boolean(),
		arenaDay4: z.boolean(),
		arenaDay5: z.boolean(),
		arenaDay6: z.boolean(),
		arenaTime: clock(m),
		arenaMinutes: int(m),
		arenaClockMinutes: num(m),
		arenaIncrement: int(m),
		arenaRated: z.boolean(),
		arenaBerserkable: z.boolean(),

		swissEnabled: z.boolean(),
		swissName: z.string().trim().max(24),
		swissWeekday: z.enum(['0', '1', '2', '3', '4', '5', '6']),
		swissTime: clock(m),
		swissStartsAt: z.union([z.literal(''), moment(m)]),
		swissRounds: int(m),
		swissInterval: int(m),
		swissClockMinutes: num(m),
		swissIncrement: int(m),
		swissRated: z.boolean()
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

/** The playoff result: every tied player, best first, comma separated Lichess ids. */
export const tieFormSchema = (m: AdminSeasonMessages) =>
	z.object({
		kind: z.enum(['playoff', 'shared']),
		order: z.string().trim().max(400),
		note: reasonField(m)
	});

export const awardFormSchema = (m: AdminSeasonMessages) =>
	z.object({
		userId: text(m, 64),
		rank: z.enum(['1', '2', '3']),
		shared: z.boolean(),
		reason: reasonField(m),
		stepUpCode: codeField(m)
	});

/** Server-side: one planned tournament as the planner posts it (UTC ms, already validated by the planner). */
export const PlannedRowSchema = z.object({
	kind: z.enum(['arena', 'swiss']),
	name: z.string().trim().min(2).max(30),
	startsAt: z.number().int(),
	minutes: z.number().int().min(1).max(1440).optional(),
	rounds: z.number().int().min(1).max(200).optional(),
	roundIntervalSeconds: z.number().int().min(-1).max(604_800).optional(),
	limitSeconds: z.number().int().min(0).max(10_800),
	incrementSeconds: z.number().int().min(0).max(180),
	rated: z.boolean(),
	berserkable: z.boolean().optional(),
	prizeDeciding: z.boolean()
});
export type PlannedRow = z.infer<typeof PlannedRowSchema>;
