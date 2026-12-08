import { fail, type ActionFailure, type RequestEvent } from '@sveltejs/kit';
import { DEFAULT_LOCALE, isLocale, type Locale } from '#lib/i18n/locales.js';
import { translate, type TranslationKey } from '#lib/i18n/index.js';
import { appealSchema, joinSchema, leaveSchema, withdrawSchema } from '#lib/schemas/account.js';
import { createRateLimiter } from '#lib/server/auth/rate-limit.js';
import { db } from '#lib/server/db/index.js';
import {
	acceptRules,
	createAppeal,
	getCurrentRules,
	joinSeason,
	leaveSeason,
	withdrawAppeal
} from '#lib/server/participation/index.js';
import { appealSeasonRow, joinSeasonRow, participantSeasonRow } from './seasons.server.js';
import { suiParseFormData } from '#lib/sui/form/kit.js';
import type { JoinErrorCode } from './types.js';

// Mutations of a signed-in player. The hooks already refused a foreign Origin and attached the
// session; every action here re-checks the session, is rate limited per user and uses the
// server clock. An invitation code is read from the form, handed to the service and dropped:
// it is never logged, echoed back or put in an error.

/** Per user: a handful of attempts, then one every ten seconds. */
export const accountLimits = {
	join: createRateLimiter({ capacity: 8, refillPerSecond: 0.1 }),
	leave: createRateLimiter({ capacity: 4, refillPerSecond: 0.05 }),
	appeal: createRateLimiter({ capacity: 5, refillPerSecond: 0.02 })
} as const;

type Event = Pick<RequestEvent, 'locals' | 'request' | 'params'>;

export interface ActionFailureData {
	code: JoinErrorCode;
	errors: Record<string, string[]>;
	retryAfterSeconds?: number;
	reasons?: readonly string[];
}

const localeOf = (event: Event): Locale =>
	isLocale(event.params.lang) ? event.params.lang : DEFAULT_LOCALE;

const STATUS: Partial<Record<JoinErrorCode, number>> = {
	unauthenticated: 401,
	invalid_input: 400,
	rate_limited: 429,
	not_current: 409,
	not_allowed: 409,
	already_open: 409,
	not_open: 409,
	not_eligible: 422
};

function refuse(
	event: Event,
	code: JoinErrorCode,
	extra: { field?: string; reasons?: readonly string[]; retryAfterSeconds?: number } = {}
): ActionFailure<ActionFailureData> {
	const locale = localeOf(event);
	const text = translate(locale, `account.err.${code}` as TranslationKey);
	const reasons = extra.reasons?.map((reason) =>
		translate(locale, `account.reason.${reason}` as TranslationKey)
	);
	return fail(STATUS[code] ?? 422, {
		code,
		errors: { [extra.field ?? '']: [reasons && reasons.length > 0 ? reasons.join(' ') : text] },
		...(extra.retryAfterSeconds === undefined
			? {}
			: { retryAfterSeconds: extra.retryAfterSeconds }),
		...(extra.reasons ? { reasons: extra.reasons } : {})
	});
}

type Gate =
	| { ok: true; userId: number; now: number; seasonId: string }
	| { ok: false; failure: ActionFailure<ActionFailureData> };

type Subject = 'join' | 'participant' | 'appeal';

function gate(event: Event, limiter: keyof typeof accountLimits, subject: Subject): Gate {
	const user = event.locals.user;
	if (!user) return { ok: false, failure: refuse(event, 'unauthenticated') };
	const now = Date.now();
	const taken = accountLimits[limiter].take(String(user.id), now);
	if (!taken.ok) {
		return {
			ok: false,
			failure: refuse(event, 'rate_limited', { retryAfterSeconds: taken.retryAfterSeconds })
		};
	}
	const season =
		subject === 'join'
			? joinSeasonRow(db())
			: subject === 'appeal'
				? appealSeasonRow(db(), user.id)
				: participantSeasonRow(db(), user.id);
	if (!season) {
		return {
			ok: false,
			failure: refuse(event, subject === 'appeal' ? 'not_in_review' : 'unknown_season')
		};
	}
	return { ok: true, userId: user.id, now, seasonId: season.id };
}

const messages = (locale: Locale) => ({
	accept: translate(locale, 'account.join.rules.acceptRequired'),
	invite: translate(locale, 'account.join.invite.format'),
	required: translate(locale, 'account.appeal.required'),
	tooLong: translate(locale, 'account.appeal.tooLong')
});

const invalid = (event: Event, errors: Record<string, string[]>) =>
	fail(400, { code: 'invalid_input' as const, errors });

/** Join the season: rules accepted (the version that was shown) and an optional invitation code. */
export async function join(event: Event) {
	const form = await event.request.formData();
	const parsed = suiParseFormData(joinSchema(messages(localeOf(event))), form);
	if (!parsed.ok) return invalid(event, parsed.errors);
	const g = gate(event, 'join', 'join');
	if (!g.ok) return g.failure;
	const current = getCurrentRules(db(), g.now);
	if (current === null) return refuse(event, 'no_rules_published');
	if (current.version !== parsed.data.rulesVersion) return refuse(event, 'not_current');
	const result = joinSeason(
		db(),
		{
			seasonId: g.seasonId,
			userId: g.userId,
			acceptedRulesVersion: parsed.data.rulesVersion,
			...(parsed.data.inviteCode === '' ? {} : { inviteCode: parsed.data.inviteCode })
		},
		g.now
	);
	if (result.ok) return { ok: true as const, status: result.status, changed: result.changed };
	if (result.error === 'not_eligible') {
		return refuse(event, 'not_eligible', {
			reasons: result.reasons,
			field: result.reasons.some((r) => r.startsWith('invite_')) ? 'inviteCode' : ''
		});
	}
	return refuse(event, result.error);
}

/** Accept a newer rules version (the banner on `/me`). */
export async function accept(event: Event) {
	const form = await event.request.formData();
	const parsed = suiParseFormData(joinSchema(messages(localeOf(event))), form);
	if (!parsed.ok) return invalid(event, parsed.errors);
	const g = gate(event, 'join', 'participant');
	if (!g.ok) return g.failure;
	const result = acceptRules(
		db(),
		{ seasonId: g.seasonId, userId: g.userId, version: parsed.data.rulesVersion },
		g.now
	);
	return result.ok ? { ok: true as const } : refuse(event, result.error);
}

/** Leave the season (status `removed`, reason `left`). */
export async function leave(event: Event) {
	const parsed = suiParseFormData(leaveSchema, await event.request.formData());
	if (!parsed.ok) return invalid(event, parsed.errors);
	const g = gate(event, 'leave', 'participant');
	if (!g.ok) return g.failure;
	const result = leaveSeason(db(), { seasonId: g.seasonId, userId: g.userId }, g.now);
	return result.ok ? { ok: true as const } : refuse(event, result.error);
}

export async function appeal(event: Event) {
	const parsed = suiParseFormData(
		appealSchema(messages(localeOf(event))),
		await event.request.formData()
	);
	if (!parsed.ok) return invalid(event, parsed.errors);
	const g = gate(event, 'appeal', 'appeal');
	if (!g.ok) return g.failure;
	const result = createAppeal(
		db(),
		{ seasonId: g.seasonId, userId: g.userId, text: parsed.data.text },
		g.now
	);
	if (result.ok) return { ok: true as const, deadlineAt: result.deadlineAt };
	return refuse(event, result.error, { field: result.error === 'invalid_input' ? 'text' : '' });
}

export async function withdraw(event: Event) {
	const parsed = suiParseFormData(withdrawSchema, await event.request.formData());
	if (!parsed.ok) return invalid(event, parsed.errors);
	const g = gate(event, 'appeal', 'participant');
	if (!g.ok) return g.failure;
	const result = withdrawAppeal(
		db(),
		{ appealId: parsed.data.appealId, userId: g.userId },
		g.now
	);
	return result.ok ? { ok: true as const } : refuse(event, result.error);
}
