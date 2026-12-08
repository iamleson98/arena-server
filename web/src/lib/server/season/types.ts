// Plain input/output shapes of the pure season engine. All times are UTC ms integers.

export const HOUR_MS = 3_600_000;
export const DAY_MS = 24 * HOUR_MS;

export type TournamentKind = 'arena' | 'swiss';
export type TournamentStatus = 'created' | 'started' | 'finished' | 'cancelled' | 'terminated';
export type ParticipantStatus = 'pending' | 'active' | 'removed' | 'dq';
export type SeasonState = 'scheduled' | 'live' | 'closing' | 'review' | 'final';
export type Registration = 'open' | 'approval' | 'invite_only';

export interface FinalMonthRequirement {
	required: boolean;
	/** The final month is `[endsAt - windowMs, endsAt)` measured on the tournament's Lichess startsAt. */
	windowMs: number;
}

export interface EligibilityThresholds {
	minAccountAgeMs: number;
	minRatedGames: number;
	requireRulesAccepted: boolean;
}

/** A rating band: ratings from `min` up to `max` inclusive; `max` is null for the open top band. */
export interface RatingBand {
	key: string;
	min: number;
	max: number | null;
}

export interface SeasonConfig {
	/** Index 0 is rank 1. Ranks past the table get `participationPoints`. */
	pointsTable: readonly number[];
	participationPoints: number;
	bestN: number;
	/** Field-size scaling constant K: points are multiplied by `min(1, field / K)`. */
	fieldScaleK: number;
	minField: number;
	swissMultiplier: number;
	arenaWeight: number;
	/** Maximum counted tournaments per ISO week (Monday start, shifted by `weekOffsetMs`). */
	weeklyCap: number;
	/** Added to a UTC time before taking its week: +7 h makes weeks start Monday 00:00 ICT (no DST). */
	weekOffsetMs: number;
	minCountedTournaments: number;
	finalMonthRequirement: FinalMonthRequirement;
	eligibility: EligibilityThresholds;
	/** Perfs that count; empty means every perf counts. */
	perfScope: readonly string[];
	reviewHoldDays: number;
	closingCapMs: number;
	registration: Registration;
	/** Rating bands (default `DEFAULT_BANDS`); contiguous, ascending, from 0 to an open top band. */
	bands?: readonly RatingBand[];
}

export interface SeasonWindow {
	startsAt: number;
	endsAt: number;
}

export interface TournamentInput {
	id: string;
	kind: TournamentKind;
	perf: string;
	startsAt: number;
	/** Lichess finish time; null until the tournament finished. */
	finishedAt: number | null;
	status: TournamentStatus;
	createdByPortal: boolean;
	/** Rating cap of a bracket; a result counts only if the user's season peak in `perf` is <= cap. */
	bracketCap?: number;
	/** True once the final re-sync of the results has been mirrored; official scoring needs it. */
	finalized: boolean;
	/** Field size frozen at the final sync; wins over the computed field when present. */
	fieldOverride?: number;
}

export interface ResultInput {
	tournamentId: string;
	userId: string;
	/** Lichess rank (1 = winner); only its order matters. */
	lichessRank: number;
	/** At least one game played (`games_played > 0`). */
	played: boolean;
	rating: number | null;
}

export interface ParticipantInput {
	userId: string;
	status: ParticipantStatus;
	joinedAt: number;
	tosViolation: boolean;
	disabled: boolean;
	/**
	 * Rating history snapshot, including the rating at season start. A bracket's peak is the maximum
	 * of the tournament's perf over `[season.startsAt, tournament.startsAt]`.
	 */
	ratingHistory: readonly RatingPoint[];
}

export interface RatingPoint {
	perf: string;
	at: number;
	rating: number;
}

export interface Exclusion {
	userId: string;
	reason: string;
}

export type ScoringErrorCode =
	| 'invalid_config'
	| 'invalid_season'
	| 'duplicate_tournament'
	| 'duplicate_result'
	| 'duplicate_participant'
	| 'invalid_result'
	| 'invalid_participant'
	| 'duplicate_rank'
	| 'invalid_tournament'
	| 'unknown_tournament';

export interface ScoringError {
	code: ScoringErrorCode;
	message: string;
}

export type Result<T, E = ScoringError> =
	{ ok: true; value: T } | { ok: false; errors: readonly E[] };

/** Why a tournament scores nothing for anyone. */
export type TournamentGate =
	| 'not_portal'
	| 'not_finished'
	| 'past_closing_cap'
	| 'not_finalized'
	| 'before_season_start'
	| 'after_season_end'
	| 'out_of_scope'
	| 'below_min_field';

/** Why one user's result in a tournament did not count. */
export type NotCountedReason =
	| TournamentGate
	| 'not_active'
	| 'excluded'
	| 'not_played'
	| 'bracket_void'
	| 'bracket_pending'
	| 'weekly_cap'
	| 'beyond_best_n';

export interface BreakdownEntry {
	tournamentId: string;
	kind: TournamentKind;
	startsAt: number;
	counted: boolean;
	/**
	 * Exact points numerator over `Standings.pointsDen` (also set when the result did not count
	 * because of the weekly cap or best-N). Use `displayPoints` to show it.
	 */
	pointsNum: number;
	/**
	 * Rank after removing excluded users, voided results and non-players; null if not ranked.
	 * A `bracket_pending` result keeps its slot (rank set) but is paid 0.
	 */
	rank: number | null;
	/** Participants with at least one game ever accepted (before exclusions), or the frozen override. */
	field: number;
	/** `min(1, field / K)`. */
	scale: number;
	/** Swiss multiplier or arena weight. */
	weight: number;
	reason?: NotCountedReason;
}

export interface StandingRow {
	rank: number;
	userId: string;
	/** Exact points numerator over `Standings.pointsDen`. */
	pointsNum: number;
	countedCount: number;
	firstPlaces: number;
	podiums: number;
	/** Mean rank over counted tournaments; null when none counted. */
	averageRank: number | null;
	breakdown: readonly BreakdownEntry[];
}

export interface ExcludedUser {
	userId: string;
	reason: string;
}

export interface TournamentSummary {
	tournamentId: string;
	gate: TournamentGate | null;
	field: number;
	scale: number;
	weight: number;
	/** Results in this tournament waiting for a rating-history snapshot. */
	bracketPending: number;
}

export interface Standings {
	/** Common denominator of every `pointsNum`: `fieldScaleK * 1000`. */
	pointsDen: number;
	rows: readonly StandingRow[];
	excluded: readonly ExcludedUser[];
	tournaments: readonly TournamentSummary[];
}

export interface PodiumPlace {
	/** 1, 2 or 3; the user's place is settled. */
	place: 1 | 2 | 3;
	userId: string;
	/** `points` when no tie, `head_to_head` for the mini-league, `playoff` for the injected result. */
	resolvedBy: 'points' | 'head_to_head' | 'playoff';
}

export interface PodiumTie {
	/** The shared place (first place of the tied group). */
	sharedPlace: number;
	/** Places of the top 3 the group contests. */
	slots: number;
	userIds: readonly string[];
	pointsNum: number;
}

export interface PodiumIneligible {
	userId: string;
	reasons: readonly PodiumIneligibleReason[];
}

export type PodiumIneligibleReason =
	'too_few_tournaments' | 'no_final_month_tournament' | 'excluded' | 'flagged';

export interface Podium {
	places: readonly PodiumPlace[];
	/** Unresolved ties touching the top 3: needs a Lichess playoff or a stated shared prize. */
	ties: readonly PodiumTie[];
	needsPlayoff: boolean;
	ineligible: readonly PodiumIneligible[];
}
