import {
	DEFAULT_SEASON_CONFIG,
	DAY_MS,
	canCreateTournament,
	validateConfig,
	type PlanDecision,
	type SeasonConfig,
	type SeasonState,
	type TournamentPlan
} from '../season/index.ts';
import { perfFromClock } from '../sync/jobs/tournamentsDiscover.ts';
import {
	ALLOW_LIST_MAX,
	QUOTA_PRIVATE_PER_DAY,
	QUOTA_PUBLIC_PER_DAY,
	TOURNAMENT_NAME_MAX,
	TOURNAMENT_NAME_MIN
} from './config.ts';

// Pure planning: validation of a season tournament and the exact Lichess form it becomes.
// No I/O, no clock: `now` and the counters are parameters.

export interface ClockSpec {
	limitSeconds: number;
	incrementSeconds: number;
}

interface SpecCommon {
	name: string;
	clock: ClockSpec;
	/** UTC ms. */
	startsAt: number;
	/** Default true. */
	rated?: boolean;
	/** Default true. */
	hasChat?: boolean;
	description?: string;
	/** Makes the tournament private (24 per day instead of 12). */
	password?: string;
	/** Overrides the season's eligibility thresholds (snapped to a value Lichess accepts). */
	accountAgeDays?: number;
	minRatedGames?: number;
	minRating?: number;
	/** Rating-capped bracket (D-26): also stored on the intent and the mirror row. */
	maxRating?: number;
	/** Prize-deciding events carry an `allowList` of the active participants (D-29). */
	prizeDeciding?: boolean;
}

export interface ArenaSpec extends SpecCommon {
	kind: 'arena';
	minutes: number;
	/** Default: the season config's `berserkable`, else false (D-19). */
	berserkable?: boolean;
}

export interface SwissSpec extends SpecCommon {
	kind: 'swiss';
	rounds: number;
	/** Seconds between rounds (Lichess enum, -1 = automatic). */
	roundIntervalSeconds: number;
	/** Average game length used for the end-time cap; default: Lichess's own estimate. */
	estimatedGameMs?: number;
}

export type TournamentSpec = ArenaSpec | SwissSpec;

/** The season columns planning needs. */
export interface SeasonRecord {
	id: string;
	teamId: string;
	status: SeasonState;
	startsAt: number;
	endsAt: number;
	perfs: readonly string[];
	/** The raw `season.config` JSON (a partial `SeasonConfig`, plus `berserkable`). */
	config: Record<string, unknown>;
}

export type PlanError =
	| Extract<PlanDecision, { ok: false }>['error']
	| 'invalid_config'
	| 'invalid_name'
	| 'invalid_clock'
	| 'invalid_duration'
	| 'unratable_clock'
	| 'berserk_not_allowed'
	| 'invalid_condition'
	| 'starts_in_past'
	| 'perf_out_of_scope'
	| 'allow_list_empty'
	| 'allow_list_too_long'
	| 'quota_exhausted'
	| 'no_organizer_token'
	| 'unknown_season';

export interface UsedQuota {
	public: number;
	private: number;
}

export interface PlanInput {
	season: SeasonRecord;
	spec: TournamentSpec;
	now: number;
	/** Start times of the season's other non-cancelled portal tournaments and unsent plans. */
	scheduledStartsAt: readonly number[];
	/** Creations already counted for the current Lichess day. */
	quota: UsedQuota;
	/** Usernames of the active, unflagged participants; only read for prize-deciding events. */
	allowList: readonly string[];
	allowListMax?: number;
}

export interface ValidatedPlan {
	spec: TournamentSpec;
	teamId: string;
	perf: string;
	isPrivate: boolean;
	berserkable: boolean;
	accountAgeDays: number | null;
	minRatedGames: number;
	allowList: string[] | null;
	/** Scheduled end (ms), checked against `ends_at` + the closing cap. */
	endsAt: number;
}

export type PlanResult = { ok: true; plan: ValidatedPlan } | { ok: false; errors: PlanError[] };

const ARENA_CLOCK_MINUTES = [
	0, 0.25, 0.5, 0.75, 1, 1.5, 2, 3, 4, 5, 6, 7, 8, 10, 15, 20, 25, 30, 40, 50, 60
];
const ARENA_INCREMENTS = [0, 1, 2, 3, 4, 5, 6, 7, 10, 15, 20, 25, 30, 40, 50, 60];
const ARENA_MINUTES = [
	20, 25, 30, 35, 40, 45, 50, 55, 60, 70, 80, 90, 100, 110, 120, 150, 180, 210, 240, 270, 300,
	330, 360, 420, 480, 540, 600, 720
];
const SWISS_CLOCK_SECONDS = [
	0, 15, 30, 45, 60, 90, 120, 180, 240, 300, 360, 420, 480, 600, 900, 1200, 1500, 1800, 2400,
	3000, 3600, 4200, 4800, 5400, 6000, 6600, 7200, 7800, 8400, 9000, 9600, 10200, 10800
];
const SWISS_INTERVAL_SECONDS = [
	-1, 5, 10, 20, 30, 45, 60, 120, 180, 300, 600, 900, 1200, 1800, 2700, 3600, 86400, 172800,
	604800, 99999999
];
const ACCOUNT_AGE_DAYS = [1, 3, 7, 14, 30, 60, 90, 180, 365, 730, 1095];
const ARENA_RATED_GAMES = [0, 5, 10, 15, 20, 30, 40, 50, 75, 100, 150, 200];
const SWISS_MAX_RATED_GAMES = 200;
const MIN_RATINGS = [
	1000, 1100, 1200, 1300, 1400, 1500, 1600, 1700, 1800, 1900, 2000, 2100, 2200, 2300, 2400, 2500,
	2600
];
const MAX_RATINGS = [
	800, 900, 1000, 1100, 1200, 1300, 1400, 1500, 1600, 1700, 1800, 1900, 2000, 2100, 2200
];
const SWISS_ROUNDS = { min: 3, max: 100 };
const SWISS_INCREMENT_MAX = 120;

/** `season.config` JSON merged over the defaults (nested objects merged too). */
export function resolveSeasonConfig(raw: Record<string, unknown>): SeasonConfig {
	const d = DEFAULT_SEASON_CONFIG;
	const nested = <T extends object>(key: string, base: T): T => {
		const value = raw[key];
		return value && typeof value === 'object' ? { ...base, ...(value as Partial<T>) } : base;
	};
	return {
		...d,
		...(raw as Partial<SeasonConfig>),
		eligibility: nested('eligibility', d.eligibility),
		finalMonthRequirement: nested('finalMonthRequirement', d.finalMonthRequirement)
	};
}

/** Lichess's own estimate of one game, in ms: `(limit + 30 * increment) * 1.6 + 15` seconds. */
export const estimatedGameMs = (clock: ClockSpec): number =>
	((clock.limitSeconds + 30 * clock.incrementSeconds) * 1.6 + 15) * 1000;

/** The largest allowed value not above `wanted` (never excludes someone the portal accepts). */
const snapDown = (allowed: readonly number[], wanted: number): number | null => {
	let found: number | null = null;
	for (const value of allowed)
		if (value <= wanted && (found === null || value > found)) found = value;
	return found;
};

/** The Lichess day of a time: the quota counters reset at 00:00 UTC (UNVERIFIED boundary). */
export const lichessDay = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

function validateClockAndDuration(spec: TournamentSpec, errors: Set<PlanError>): void {
	const { limitSeconds, incrementSeconds } = spec.clock;
	if (
		!Number.isInteger(limitSeconds) ||
		!Number.isInteger(incrementSeconds) ||
		limitSeconds < 0 ||
		incrementSeconds < 0 ||
		limitSeconds + incrementSeconds <= 0
	) {
		errors.add('invalid_clock');
		return;
	}
	if (spec.rated !== false) {
		const unratable =
			(limitSeconds === 15 && incrementSeconds === 0) ||
			(limitSeconds === 0 && incrementSeconds === 1);
		if (unratable) errors.add('unratable_clock');
	}
	if (spec.kind === 'arena') {
		const clockTime = limitSeconds / 60;
		if (
			!ARENA_CLOCK_MINUTES.includes(clockTime) ||
			!ARENA_INCREMENTS.includes(incrementSeconds)
		) {
			errors.add('invalid_clock');
		}
		if (!ARENA_MINUTES.includes(spec.minutes)) {
			errors.add('invalid_duration');
		} else {
			const games = (spec.minutes * 60) / (96 * clockTime + 48 * incrementSeconds + 15);
			if (games < 3 || games > 150) errors.add('invalid_duration');
		}
		if (spec.berserkable === true && incrementSeconds > clockTime * 2) {
			errors.add('berserk_not_allowed');
		}
		return;
	}
	if (!SWISS_CLOCK_SECONDS.includes(limitSeconds) || incrementSeconds > SWISS_INCREMENT_MAX) {
		errors.add('invalid_clock');
	}
	if (
		!Number.isInteger(spec.rounds) ||
		spec.rounds < SWISS_ROUNDS.min ||
		spec.rounds > SWISS_ROUNDS.max ||
		!SWISS_INTERVAL_SECONDS.includes(spec.roundIntervalSeconds) ||
		spec.roundIntervalSeconds === 99999999
	) {
		errors.add('invalid_duration');
	}
}

const seasonPlan = (spec: TournamentSpec): TournamentPlan =>
	spec.kind === 'arena'
		? { kind: 'arena', startsAt: spec.startsAt, minutes: spec.minutes }
		: {
				kind: 'swiss',
				startsAt: spec.startsAt,
				rounds: spec.rounds,
				estimatedGameMs: spec.estimatedGameMs ?? estimatedGameMs(spec.clock),
				roundIntervalMs: Math.max(0, spec.roundIntervalSeconds) * 1000
			};

/** Validates a tournament plan against the season module, Lichess's form limits and the quota. */
export function planTournament(input: PlanInput): PlanResult {
	const { season, spec, now } = input;
	const errors = new Set<PlanError>();
	const config = resolveSeasonConfig(season.config);
	if (validateConfig(config).length > 0) errors.add('invalid_config');

	const name = spec.name.trim();
	if (name.length < TOURNAMENT_NAME_MIN || name.length > TOURNAMENT_NAME_MAX) {
		errors.add('invalid_name');
	}
	validateClockAndDuration(spec, errors);

	const timeline = seasonPlan(spec);
	const decision = canCreateTournament(
		{
			status: season.status,
			startsAt: season.startsAt,
			endsAt: season.endsAt,
			closingCapMs: config.closingCapMs,
			weeklyCap: config.weeklyCap,
			weekOffsetMs: config.weekOffsetMs
		},
		timeline,
		input.scheduledStartsAt
	);
	if (!decision.ok) errors.add(decision.error);
	if (!(spec.startsAt > now)) errors.add('starts_in_past');

	const perf = perfFromClock(spec.clock.limitSeconds, spec.clock.incrementSeconds);
	const scope = config.perfScope.length > 0 ? config.perfScope : season.perfs;
	if (scope.length > 0 && !scope.includes(perf)) errors.add('perf_out_of_scope');

	if (spec.minRating !== undefined && !MIN_RATINGS.includes(spec.minRating)) {
		errors.add('invalid_condition');
	}
	if (spec.maxRating !== undefined && !MAX_RATINGS.includes(spec.maxRating)) {
		errors.add('invalid_condition');
	}
	if (
		spec.minRating !== undefined &&
		spec.maxRating !== undefined &&
		spec.minRating >= spec.maxRating
	) {
		errors.add('invalid_condition');
	}

	const requiredAge =
		spec.accountAgeDays ?? Math.ceil(config.eligibility.minAccountAgeMs / DAY_MS);
	const accountAgeDays = requiredAge > 0 ? snapDown(ACCOUNT_AGE_DAYS, requiredAge) : null;
	const requiredGames = spec.minRatedGames ?? config.eligibility.minRatedGames;
	const minRatedGames =
		spec.kind === 'arena'
			? snapDown(ARENA_RATED_GAMES, requiredGames)
			: Math.min(SWISS_MAX_RATED_GAMES, Math.max(0, Math.floor(requiredGames)));
	if (minRatedGames === null) errors.add('invalid_condition');

	let allowList: string[] | null = null;
	if (spec.prizeDeciding) {
		const max = input.allowListMax ?? ALLOW_LIST_MAX;
		allowList = [...new Set(input.allowList.map((u) => u.toLowerCase()))].sort();
		// An empty list would mean "everyone may enter": never send it.
		if (allowList.length === 0) errors.add('allow_list_empty');
		else if (allowList.length > max) errors.add('allow_list_too_long');
	}

	const isPrivate = (spec.password ?? '') !== '';
	const used = isPrivate ? input.quota.private : input.quota.public;
	if (used >= (isPrivate ? QUOTA_PRIVATE_PER_DAY : QUOTA_PUBLIC_PER_DAY)) {
		errors.add('quota_exhausted');
	}

	if (errors.size > 0 || !decision.ok) return { ok: false, errors: [...errors] };
	return {
		ok: true,
		plan: {
			spec: { ...spec, name },
			teamId: season.teamId,
			perf,
			isPrivate,
			berserkable:
				spec.kind === 'arena'
					? (spec.berserkable ?? season.config.berserkable === true)
					: false,
			accountAgeDays,
			minRatedGames: minRatedGames ?? 0,
			allowList,
			endsAt: decision.mustEndAt
		}
	};
}

/** The description Lichess shows: the organizer's text, then the creation marker. */
export const descriptionWithMarker = (description: string | undefined, marker: string): string =>
	description?.trim() ? `${description.trim()}\n\n${marker}` : marker;

const flag = (value: boolean): string => (value ? 'true' : 'false');

function addConditions(form: URLSearchParams, plan: ValidatedPlan, spec: TournamentSpec): void {
	form.set('conditions.teamMember.teamId', plan.teamId);
	if (plan.accountAgeDays !== null)
		form.set('conditions.accountAge', String(plan.accountAgeDays));
	form.set('conditions.nbRatedGame.nb', String(plan.minRatedGames));
	if (spec.minRating !== undefined)
		form.set('conditions.minRating.rating', String(spec.minRating));
	if (spec.maxRating !== undefined)
		form.set('conditions.maxRating.rating', String(spec.maxRating));
	if (plan.allowList) form.set('conditions.allowList', plan.allowList.join(','));
}

/**
 * `POST /api/tournament` and `POST /api/tournament/{id}` body (the update re-sends the same
 * form: the clock fields stay required). Field names follow the OpenAPI spec exactly.
 */
export function buildArenaForm(plan: ValidatedPlan, marker: string): URLSearchParams {
	const { spec } = plan;
	if (spec.kind !== 'arena') throw new Error('not an arena plan');
	const form = new URLSearchParams();
	form.set('name', spec.name);
	form.set('clockTime', String(spec.clock.limitSeconds / 60));
	form.set('clockIncrement', String(spec.clock.incrementSeconds));
	form.set('minutes', String(spec.minutes));
	form.set('startDate', String(spec.startsAt));
	form.set('rated', flag(spec.rated !== false));
	form.set('berserkable', flag(plan.berserkable));
	form.set('streakable', 'false');
	form.set('hasChat', flag(spec.hasChat !== false));
	form.set('description', descriptionWithMarker(spec.description, marker));
	if (plan.isPrivate) form.set('password', spec.password ?? '');
	addConditions(form, plan, spec);
	return form;
}

/** `POST /api/swiss/new/{teamId}` and `POST /api/swiss/{id}/edit` body. */
export function buildSwissForm(plan: ValidatedPlan, marker: string): URLSearchParams {
	const { spec } = plan;
	if (spec.kind !== 'swiss') throw new Error('not a swiss plan');
	const form = new URLSearchParams();
	form.set('name', spec.name);
	form.set('clock.limit', String(spec.clock.limitSeconds));
	form.set('clock.increment', String(spec.clock.incrementSeconds));
	form.set('nbRounds', String(spec.rounds));
	form.set('startsAt', String(spec.startsAt));
	form.set('roundInterval', String(spec.roundIntervalSeconds));
	form.set('rated', flag(spec.rated !== false));
	form.set('chatFor', spec.hasChat !== false ? '20' : '0');
	form.set('description', descriptionWithMarker(spec.description, marker));
	if (plan.isPrivate) form.set('password', spec.password ?? '');
	addConditions(form, plan, spec);
	return form;
}

export const buildForm = (plan: ValidatedPlan, marker: string): URLSearchParams =>
	plan.spec.kind === 'arena' ? buildArenaForm(plan, marker) : buildSwissForm(plan, marker);
