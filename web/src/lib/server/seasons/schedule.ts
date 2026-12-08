import { QUOTA_PUBLIC_PER_DAY } from '../organizer/config.ts';
import {
	estimatedGameMs,
	lichessDay,
	type ArenaSpec,
	type SwissSpec,
	type TournamentSpec
} from '../organizer/plan.ts';
import {
	DAY_MS,
	HOUR_MS,
	canCreateTournament,
	plannedEnd,
	type PlanDecision,
	type SeasonConfig,
	type SeasonState,
	type TournamentPlan
} from '../season/index.ts';
import type { ArenaTemplate, ScheduleTemplates, SwissTemplate } from './config.ts';

// Pure: expands the season's tournament templates into dated plans. No clock, no I/O.

/** Vietnam has no DST: ICT is UTC+7 all year. */
export const ICT_OFFSET_MS = 7 * HOUR_MS;

export interface ScheduleSeason {
	status: SeasonState;
	startsAt: number;
	endsAt: number;
	config: SeasonConfig;
	/** Start times of the season's tournaments that exist or are already planned (idempotent re-planning). */
	existingStartsAt: readonly number[];
	/** Public creations already counted for today's Lichess day (UTC). */
	createdToday: number;
}

export interface PlannedTournament {
	spec: TournamentSpec;
	/** The Lichess day (UTC `YYYY-MM-DD`) on which creating it stays inside the daily quota. */
	createOnDay: string;
}

export type SkipReason =
	| 'already_scheduled'
	| 'no_slot'
	| 'quota_exhausted'
	| Extract<PlanDecision, { ok: false }>['error'];

export interface SkippedTournament {
	name: string;
	startsAt: number | null;
	reason: SkipReason;
}

export interface SchedulePlan {
	plans: PlannedTournament[];
	skipped: SkippedTournament[];
}

/** ICT calendar day index (days since the epoch) of an instant. */
const ictDay = (ms: number): number => Math.floor((ms + ICT_OFFSET_MS) / DAY_MS);
/** 0 = Sunday (epoch day 0 was a Thursday). */
const weekdayOfDay = (day: number): number => (((day + 4) % 7) + 7) % 7;
const slotStart = (day: number, startMinute: number): number =>
	day * DAY_MS - ICT_OFFSET_MS + startMinute * 60_000;

function dayLabel(day: number): string {
	const date = new Date(day * DAY_MS);
	const dd = String(date.getUTCDate()).padStart(2, '0');
	const mm = String(date.getUTCMonth() + 1).padStart(2, '0');
	return `${dd}/${mm}`;
}

const swissTimeline = (tpl: SwissTemplate, startsAt: number): TournamentPlan => ({
	kind: 'swiss',
	startsAt,
	rounds: tpl.rounds,
	estimatedGameMs: estimatedGameMs(tpl.clock),
	roundIntervalMs: Math.max(0, tpl.roundIntervalSeconds) * 1000
});

function planSwiss(
	tpl: SwissTemplate,
	season: ScheduleSeason,
	now: number,
	scheduled: number[],
	out: SchedulePlan
): number | null {
	const cap = {
		status: season.status,
		startsAt: season.startsAt,
		endsAt: season.endsAt,
		closingCapMs: season.config.closingCapMs,
		weeklyCap: season.config.weeklyCap,
		weekOffsetMs: season.config.weekOffsetMs
	};
	const candidates: number[] = [];
	if (tpl.startsAt !== null) candidates.push(tpl.startsAt);
	else {
		for (let day = ictDay(season.endsAt - 1); day >= ictDay(season.startsAt); day--) {
			if (weekdayOfDay(day) === tpl.weekday) candidates.push(slotStart(day, tpl.startMinute));
		}
	}
	// The latest start that still ends by `ends_at`: the season is decided on its last event.
	const startsAt = candidates.find((start) => {
		const end = plannedEnd(swissTimeline(tpl, start));
		return start >= season.startsAt && end !== null && end <= season.endsAt;
	});
	if (startsAt === undefined || startsAt <= now) {
		out.skipped.push({ name: tpl.name, startsAt: startsAt ?? null, reason: 'no_slot' });
		return null;
	}
	if (season.existingStartsAt.includes(startsAt)) {
		out.skipped.push({ name: tpl.name, startsAt, reason: 'already_scheduled' });
		return ictDay(startsAt);
	}
	const decision = canCreateTournament(cap, swissTimeline(tpl, startsAt), scheduled);
	if (!decision.ok) {
		out.skipped.push({ name: tpl.name, startsAt, reason: decision.error });
		return null;
	}
	scheduled.push(startsAt);
	const spec: SwissSpec = {
		kind: 'swiss',
		name: tpl.name,
		clock: tpl.clock,
		startsAt,
		rounds: tpl.rounds,
		roundIntervalSeconds: tpl.roundIntervalSeconds,
		rated: tpl.rated,
		prizeDeciding: true
	};
	out.plans.push({ spec, createOnDay: '' });
	return ictDay(startsAt);
}

function planArenas(
	tpl: ArenaTemplate,
	season: ScheduleSeason,
	now: number,
	swissDay: number | null,
	scheduled: number[],
	out: SchedulePlan
): void {
	const cap = {
		status: season.status,
		startsAt: season.startsAt,
		endsAt: season.endsAt,
		closingCapMs: season.config.closingCapMs,
		weeklyCap: season.config.weeklyCap,
		weekOffsetMs: season.config.weekOffsetMs
	};
	for (let day = ictDay(Math.max(now, season.startsAt)); day <= ictDay(season.endsAt); day++) {
		if (!tpl.weekdays.includes(weekdayOfDay(day)) || day === swissDay) continue;
		const startsAt = slotStart(day, tpl.startMinute);
		if (startsAt <= now || startsAt < season.startsAt) continue;
		if (startsAt >= season.endsAt) break;
		const name = `${tpl.name} ${dayLabel(day)}`;
		if (season.existingStartsAt.includes(startsAt)) {
			out.skipped.push({ name, startsAt, reason: 'already_scheduled' });
			continue;
		}
		const decision = canCreateTournament(
			cap,
			{ kind: 'arena', startsAt, minutes: tpl.minutes },
			scheduled
		);
		if (!decision.ok) {
			out.skipped.push({ name, startsAt, reason: decision.error });
			continue;
		}
		scheduled.push(startsAt);
		const spec: ArenaSpec = {
			kind: 'arena',
			name,
			clock: tpl.clock,
			startsAt,
			minutes: tpl.minutes,
			rated: tpl.rated,
			berserkable: tpl.berserkable,
			prizeDeciding: false
		};
		out.plans.push({ spec, createOnDay: '' });
	}
}

/**
 * The dated tournament plans of a season, ready for the organizer's `createSeasonTournament`.
 * Respects the weekly cap (the final swiss is placed first so its week keeps its slot), the
 * closing cap and `ends_at`, and spreads creation over Lichess days of at most
 * `QUOTA_PUBLIC_PER_DAY`. Planning again after some were created adds nothing (same start = same plan).
 */
export function planSeasonSchedule(
	season: ScheduleSeason,
	templates: ScheduleTemplates,
	now: number
): SchedulePlan {
	const out: SchedulePlan = { plans: [], skipped: [] };
	const scheduled = [...season.existingStartsAt];
	const swissDay = templates.swiss
		? planSwiss(templates.swiss, season, now, scheduled, out)
		: null;
	if (templates.arena) planArenas(templates.arena, season, now, swissDay, scheduled, out);
	out.plans.sort((a, b) => a.spec.startsAt - b.spec.startsAt);

	// Creation days: fill today's remaining quota, then the following days.
	let dayStart = Math.floor(now / DAY_MS) * DAY_MS;
	let free = Math.max(0, QUOTA_PUBLIC_PER_DAY - season.createdToday);
	const kept: PlannedTournament[] = [];
	for (const plan of out.plans) {
		while (free === 0) {
			dayStart += DAY_MS;
			free = QUOTA_PUBLIC_PER_DAY;
		}
		if (dayStart >= plan.spec.startsAt) {
			out.skipped.push({
				name: plan.spec.name,
				startsAt: plan.spec.startsAt,
				reason: 'quota_exhausted'
			});
			continue;
		}
		free--;
		kept.push({ ...plan, createOnDay: lichessDay(dayStart) });
	}
	out.plans = kept;
	return out;
}
