import type { TranslationKey } from '#lib/i18n/index.js';

/** The words for every reason the organizer's validation or the schedule planner gives. */
export const PLAN_ERROR_KEYS: Record<string, TranslationKey> = {
	already_scheduled: 'adminseason.plan.err.already_scheduled',
	no_slot: 'adminseason.plan.err.no_slot',
	season_closed: 'adminseason.plan.err.season_closed',
	invalid_plan: 'adminseason.plan.err.invalid_plan',
	starts_before_season: 'adminseason.plan.err.starts_before_season',
	starts_after_season_end: 'adminseason.plan.err.starts_after_season_end',
	ends_after_cap: 'adminseason.plan.err.ends_after_cap',
	weekly_cap_reached: 'adminseason.plan.err.weekly_cap_reached',
	invalid_config: 'adminseason.plan.err.invalid_config',
	invalid_name: 'adminseason.plan.err.invalid_name',
	invalid_clock: 'adminseason.plan.err.invalid_clock',
	invalid_duration: 'adminseason.plan.err.invalid_duration',
	unratable_clock: 'adminseason.plan.err.unratable_clock',
	berserk_not_allowed: 'adminseason.plan.err.berserk_not_allowed',
	invalid_condition: 'adminseason.plan.err.invalid_condition',
	starts_in_past: 'adminseason.plan.err.starts_in_past',
	perf_out_of_scope: 'adminseason.plan.err.perf_out_of_scope',
	allow_list_empty: 'adminseason.plan.err.allow_list_empty',
	allow_list_too_long: 'adminseason.plan.err.allow_list_too_long',
	quota_exhausted: 'adminseason.plan.err.quota_exhausted',
	no_organizer_token: 'adminseason.plan.err.no_organizer_token',
	unknown_season: 'adminseason.plan.err.unknown_season'
};

/** `5+0`: the base time in minutes (a fraction for under a minute) and the increment in seconds. */
export const formatClock = (limitSeconds: number, incrementSeconds: number): string =>
	`${limitSeconds / 60}+${incrementSeconds}`;

/** Why a creation is not confirmed yet (the organizer's `pending` outcome). */
export const PENDING_KEYS: Record<string, TranslationKey> = {
	in_flight: 'adminseason.pending.in_flight',
	retry_later: 'adminseason.pending.retry_later',
	quota: 'adminseason.pending.quota',
	paused: 'adminseason.pending.paused',
	auth: 'adminseason.pending.auth',
	unknown_outcome: 'adminseason.pending.unknown_outcome'
};
