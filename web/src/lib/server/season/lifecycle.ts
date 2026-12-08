import { closingCapAt, finishedPastCap, weekIndex } from './rules.ts';
import type {
	Podium,
	SeasonConfig,
	SeasonState,
	SeasonWindow,
	Standings,
	TournamentKind,
	TournamentStatus
} from './types.ts';
import { DAY_MS, HOUR_MS } from './types.ts';

export const SEASON_STATES: readonly SeasonState[] = [
	'scheduled',
	'live',
	'closing',
	'review',
	'final'
];

export interface TournamentFacts {
	id: string;
	status: TournamentStatus;
	startsAt: number;
	/** Lichess finish time of a finished tournament. */
	finishedAt: number | null;
	/** Completion time of the latest re-sync that mirrored this tournament's final results. */
	lastFinalSyncAt: number | null;
}

export interface LifecycleFacts {
	season: SeasonWindow & { frozenAt: number | null; reviewEndsAt: number | null };
	config: Pick<SeasonConfig, 'reviewHoldDays' | 'closingCapMs'>;
	/** Every portal-created tournament of the season (the loader passes all of them, any status). */
	tournaments: readonly TournamentFacts[];
	/** User ids of the CURRENT standings' top 20 (fewer when the standings are shorter), best first. */
	top20Ids: readonly string[];
	/** Last profile re-check time per user id. */
	profileCheckedAt: ReadonlyMap<string, number>;
	standingsCount: number;
	/** `bracket_pending` results still waiting for a rating-history snapshot. */
	bracketPendingCount: number;
	/** Appeals still waiting for the owner's answer: the review is not over while one is open. */
	openAppeals: number;
}

export interface Transition {
	from: SeasonState;
	to: SeasonState;
	/** Values the DB applies in the same compare-and-set UPDATE. */
	set: { frozenAt?: number; reviewEndsAt?: number };
}

interface TransitionRule {
	from: SeasonState;
	to: SeasonState;
	/** Applied by `nextTransition` on its own; `review -> final` only through `finalise`. */
	auto: boolean;
	guard: (facts: LifecycleFacts, now: number) => boolean;
}

/** A tournament that starts at or after `ends_at` scores 0 and never holds the season open. */
const countsForSeason = (t: TournamentFacts, season: SeasonWindow): boolean =>
	t.startsAt < season.endsAt;

/** Finished inside the closing cap: scored, so its final results must have been re-synced. */
const finishedInCap = (t: TournamentFacts, f: LifecycleFacts): boolean =>
	t.status === 'finished' &&
	t.finishedAt !== null &&
	!finishedPastCap(t.finishedAt, f.season, f.config.closingCapMs);

/**
 * Closing ends once every season tournament is settled: finished inside the cap and re-synced
 * after it ended, or cancelled/terminated. From `ends_at + cap` on, anything not finished inside
 * the cap (started, created, vanished, finished late) is void-settled; it scores 0.
 */
export function allTournamentsSettled(facts: LifecycleFacts, now: number): boolean {
	const capReached = now >= closingCapAt(facts.season, facts.config.closingCapMs);
	return facts.tournaments.every((t) => {
		if (!countsForSeason(t, facts.season)) return true;
		if (finishedInCap(t, facts)) {
			return (
				t.lastFinalSyncAt !== null &&
				t.finishedAt !== null &&
				t.lastFinalSyncAt >= t.finishedAt
			);
		}
		return capReached || t.status === 'cancelled' || t.status === 'terminated';
	});
}

export const TRANSITIONS: readonly TransitionRule[] = [
	{ from: 'scheduled', to: 'live', auto: true, guard: (f, now) => now >= f.season.startsAt },
	{ from: 'live', to: 'closing', auto: true, guard: (f, now) => now >= f.season.endsAt },
	{
		from: 'closing',
		to: 'review',
		auto: true,
		guard: (f, now) => now >= f.season.endsAt && allTournamentsSettled(f, now)
	},
	{ from: 'review', to: 'final', auto: false, guard: () => false }
];

export function isTransitionAllowed(from: SeasonState, to: SeasonState): boolean {
	return TRANSITIONS.some((r) => r.from === from && r.to === to);
}

function lastFinish(facts: LifecycleFacts): number {
	let last = facts.season.endsAt;
	for (const t of facts.tournaments) {
		if (finishedInCap(t, facts) && t.finishedAt !== null && t.finishedAt > last)
			last = t.finishedAt;
	}
	return last;
}

/** The due automatic transition (one step only, never a skip) or null. Pure and replayable. */
export function nextTransition(
	state: SeasonState,
	facts: LifecycleFacts,
	now: number
): Transition | null {
	const rule = TRANSITIONS.find((r) => r.from === state && r.auto);
	if (!rule || !rule.guard(facts, now)) return null;
	const set: Transition['set'] = {};
	if (rule.to === 'review') {
		set.frozenAt = facts.season.frozenAt ?? now;
		set.reviewEndsAt = Math.max(
			facts.season.reviewEndsAt ?? 0,
			lastFinish(facts) + facts.config.reviewHoldDays * DAY_MS
		);
	}
	return { from: rule.from, to: rule.to, set };
}

export type ApplyResult =
	| { ok: true; state: SeasonState; applied: boolean }
	| { ok: false; error: 'skips_a_state' | 'not_allowed' | 'requires_finalise' };

/**
 * Replaying an already applied transition is a no-op; a stale one that would skip is refused.
 * `review -> final` is never applied here: it goes through `finalise`, which checks every guard.
 */
export function applyTransition(
	current: SeasonState,
	t: Pick<Transition, 'from' | 'to'>
): ApplyResult {
	if (!isTransitionAllowed(t.from, t.to)) return { ok: false, error: 'not_allowed' };
	const cur = SEASON_STATES.indexOf(current);
	const to = SEASON_STATES.indexOf(t.to);
	if (cur >= to) return { ok: true, state: current, applied: false };
	if (t.from === 'review' && t.to === 'final') return { ok: false, error: 'requires_finalise' };
	if (current === t.from) return { ok: true, state: t.to, applied: true };
	return { ok: false, error: 'skips_a_state' };
}

export type FinaliseBlock =
	| 'not_in_review'
	| 'not_frozen'
	| 'review_window_not_elapsed'
	| 'review_window_too_short'
	| 'tournament_not_settled'
	| 'final_resync_not_recent'
	| 'top_profiles_not_checked'
	| 'top_profiles_not_recent'
	| 'bracket_pending'
	| 'appeals_open'
	| 'podium_unresolved';

export type FinaliseDecision = { ok: true } | { ok: false; blocks: readonly FinaliseBlock[] };

const FRESH_MS = HOUR_MS;

/**
 * REVIEW-3 row 9: refused unless the season is frozen, the review window has elapsed (>= last
 * finish + hold days), no bracket result is pending, and within the last hour every scored
 * tournament had a final re-sync and each of the current top 20 profiles was checked.
 */
export function canFinalise(
	facts: LifecycleFacts,
	now: number,
	state: SeasonState = 'review'
): FinaliseDecision {
	const blocks: FinaliseBlock[] = [];
	if (state !== 'review') blocks.push('not_in_review');
	if (facts.season.frozenAt === null) blocks.push('not_frozen');
	const minReviewEnd = lastFinish(facts) + facts.config.reviewHoldDays * DAY_MS;
	const reviewEndsAt = facts.season.reviewEndsAt;
	if (reviewEndsAt === null || reviewEndsAt < minReviewEnd)
		blocks.push('review_window_too_short');
	if (now < minReviewEnd || (reviewEndsAt !== null && now < reviewEndsAt)) {
		blocks.push('review_window_not_elapsed');
	}
	if (!allTournamentsSettled(facts, now)) blocks.push('tournament_not_settled');
	const recent = (at: number | undefined): boolean =>
		at !== undefined && at <= now && now - at <= FRESH_MS;
	const scored = facts.tournaments.filter((t) => finishedInCap(t, facts));
	if (!scored.every((t) => recent(t.lastFinalSyncAt ?? undefined)))
		blocks.push('final_resync_not_recent');
	const ids = facts.top20Ids;
	const distinct = new Set(ids).size === ids.length;
	const missing = ids.some((id) => !facts.profileCheckedAt.has(id));
	if (!distinct || missing || ids.length < Math.min(20, facts.standingsCount)) {
		blocks.push('top_profiles_not_checked');
	} else if (!ids.every((id) => recent(facts.profileCheckedAt.get(id)))) {
		blocks.push('top_profiles_not_recent');
	}
	if (facts.bracketPendingCount > 0) blocks.push('bracket_pending');
	if (facts.openAppeals > 0) blocks.push('appeals_open');
	return blocks.length === 0 ? { ok: true } : { ok: false, blocks };
}

/** Explicit, audited way to settle a top-3 tie: a Lichess playoff result or a declared shared place. */
export interface PodiumResolution {
	kind: 'playoff' | 'shared';
	/** Audit log entry that recorded the owner's decision; required. */
	auditRef: string;
	/** Every user of every unresolved tie must be listed. */
	userIds: readonly string[];
}

export type FinaliseResult =
	| { kind: 'already_final' }
	| { kind: 'blocked'; reasons: readonly FinaliseBlock[] }
	| {
			kind: 'ok';
			transition: { from: 'review'; to: 'final' };
			/** Present when the podium contains ties settled by the owner's resolution. */
			resolution: PodiumResolution | null;
	  };

/** The one finalise entry: compare-and-set `review -> final` only on `ok`. */
export function finalise(
	state: SeasonState,
	facts: LifecycleFacts,
	podium: Podium,
	now: number,
	resolution?: PodiumResolution
): FinaliseResult {
	if (state === 'final') return { kind: 'already_final' };
	const decision = canFinalise(facts, now, state);
	const reasons: FinaliseBlock[] = decision.ok ? [] : [...decision.blocks];
	let settledBy: PodiumResolution | null = null;
	if (podium.ties.length > 0) {
		const covered = new Set(resolution?.userIds ?? []);
		const complete =
			resolution !== undefined &&
			resolution.auditRef.length > 0 &&
			podium.ties.every((t) => t.userIds.every((id) => covered.has(id)));
		if (complete) settledBy = resolution ?? null;
		else reasons.push('podium_unresolved');
	}
	if (reasons.length > 0) return { kind: 'blocked', reasons };
	return { kind: 'ok', transition: { from: 'review', to: 'final' }, resolution: settledBy };
}

/** Pending bracket results across the season, for `LifecycleFacts.bracketPendingCount`. */
export function bracketPendingCount(standings: Standings): number {
	return standings.tournaments.reduce((sum, t) => sum + t.bracketPending, 0);
}

export interface TournamentPlan {
	kind: TournamentKind;
	startsAt: number;
	/** Arena length in minutes. */
	minutes?: number;
	/** Swiss rounds, with the estimated game time and the round interval in ms. */
	rounds?: number;
	estimatedGameMs?: number;
	roundIntervalMs?: number;
}

export type PlanDecision =
	| { ok: true; mustEndAt: number }
	| {
			ok: false;
			error:
				| 'season_closed'
				| 'invalid_plan'
				| 'starts_before_season'
				| 'starts_after_season_end'
				| 'ends_after_cap'
				| 'weekly_cap_reached';
	  };

/** Scheduled end of a plan, or null when its inputs are unusable. */
export function plannedEnd(plan: TournamentPlan): number | null {
	if (!Number.isFinite(plan.startsAt)) return null;
	if (plan.kind === 'arena') {
		const { minutes } = plan;
		return minutes !== undefined && Number.isFinite(minutes) && minutes > 0
			? plan.startsAt + minutes * 60_000
			: null;
	}
	const { rounds, estimatedGameMs, roundIntervalMs } = plan;
	if (
		rounds === undefined ||
		estimatedGameMs === undefined ||
		roundIntervalMs === undefined ||
		!Number.isFinite(rounds) ||
		rounds <= 0 ||
		!Number.isFinite(estimatedGameMs) ||
		estimatedGameMs <= 0 ||
		!Number.isFinite(roundIntervalMs) ||
		roundIntervalMs < 0
	) {
		return null;
	}
	return plan.startsAt + rounds * (estimatedGameMs + roundIntervalMs);
}

/**
 * A season tournament must start inside the season, end by `ends_at` + the closing cap, and not
 * push its week above `weeklyCap` portal tournaments (`scheduledStartsAt` = start times of the
 * season's other non-cancelled portal tournaments). The creation-time cap is what really bounds
 * volume; the scoring-time weekly cap is the safety net.
 */
export function canCreateTournament(
	season: SeasonWindow & {
		status: SeasonState;
		closingCapMs: number;
		weeklyCap: number;
		weekOffsetMs: number;
	},
	plan: TournamentPlan,
	scheduledStartsAt: readonly number[] = []
): PlanDecision {
	if (season.status !== 'scheduled' && season.status !== 'live') {
		return { ok: false, error: 'season_closed' };
	}
	const end = plannedEnd(plan);
	if (end === null) return { ok: false, error: 'invalid_plan' };
	if (plan.startsAt < season.startsAt) return { ok: false, error: 'starts_before_season' };
	if (plan.startsAt >= season.endsAt) return { ok: false, error: 'starts_after_season_end' };
	const mustEndAt = closingCapAt(season, season.closingCapMs);
	if (end > mustEndAt) return { ok: false, error: 'ends_after_cap' };
	const week = weekIndex(plan.startsAt, season.weekOffsetMs);
	const sameWeek = scheduledStartsAt.filter((s) => weekIndex(s, season.weekOffsetMs) === week);
	if (sameWeek.length >= season.weeklyCap) return { ok: false, error: 'weekly_cap_reached' };
	return { ok: true, mustEndAt };
}
