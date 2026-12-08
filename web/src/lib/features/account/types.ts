import type { PlayerModel } from '#lib/server/portal/types.js';

// What `GET /api/me/participation` returns (JSON-safe: numbers, strings, booleans, null; UTC ms).

export type CheckStatus = 'pass' | 'fail' | 'unknown';

export type EligibilityKey = 'accountAge' | 'ratedGames' | 'goodStanding' | 'rulesAccepted';

export interface EligibilityItem {
	key: EligibilityKey;
	status: CheckStatus;
	/** Numbers the copy shows: what is required and what the account has (null = unknown). */
	need: number | null;
	have: number | null;
}

export type ParticipationStatus = 'pending' | 'active' | 'removed' | 'dq';

export type NextStepKey =
	| 'participation.next.removed'
	| 'participation.next.disqualified'
	| 'participation.next.accept_rules'
	| 'participation.next.await_approval'
	| 'participation.next.join_team'
	| 'participation.next.play';

export interface ParticipationSummary {
	status: ParticipationStatus;
	band: string | null;
	bandProvisional: boolean;
	ratingAtJoin: number | null;
	rulesVersionAccepted: string | null;
	needsReacceptance: boolean;
	inTeam: boolean;
	nextStep: NextStepKey;
}

export interface SeasonBasics {
	id: string;
	name: string;
	status: 'scheduled' | 'live' | 'closing' | 'review' | 'final';
	registration: 'open' | 'approval' | 'invite_only';
	startsAt: number;
	endsAt: number;
	reviewEndsAt: number | null;
	/** Players can still join (the season is scheduled or live). */
	joinable: boolean;
	teamUrl: string | null;
}

export interface AppealState {
	id: string;
	status: string;
	deadlineAt: number;
	createdAt: number;
	decision: string | null;
	reply: string | null;
	text: string;
}

export interface ParticipationView {
	serverNow: number;
	authenticated: true;
	user: { lichessId: string; username: string; title: string | null };
	season: SeasonBasics | null;
	participation: ParticipationSummary | null;
	/** The mirrored profile is recent enough for an eligibility decision. */
	profileFresh: boolean;
	eligibility: EligibilityItem[];
	/** The current Official Rules version (null before the first is published). */
	rulesVersion: string | null;
	/** The invitation code is required to join (invite-only season). */
	inviteRequired: boolean;
	/** The season whose review is running (an appeal belongs to it), if any: not always `season`. */
	appealSeason: { id: string; name: string; reviewEndsAt: number | null } | null;
	/** The player took part in the season under review. */
	appealParticipant: boolean;
	/** The user may file an appeal now (season in review, window open, entitled). */
	appealOpen: boolean;
	appealDeadline: number | null;
	appeal: AppealState | null;
	flagged: boolean;
	/** Season rank, results and trophies (the public profile model); null until they play. */
	player: PlayerModel | null;
}

export type ApiFailure = { authenticated: false } | { error: string };

export type JoinErrorCode =
	| 'unauthenticated'
	| 'invalid_input'
	| 'unknown_season'
	| 'not_allowed'
	| 'profile_refresh_needed'
	| 'no_rules_published'
	| 'not_eligible'
	| 'rate_limited'
	| 'not_current'
	| 'not_participant'
	| 'not_active'
	| 'season_final'
	| 'not_in_review'
	| 'no_deadline'
	| 'window_closed'
	| 'not_entitled'
	| 'already_open'
	| 'unknown_appeal'
	| 'not_open'
	| 'recompute_failed'
	| 'already_dq'
	| 'use_disqualify'
	| 'refile_limit'
	| 'already_decided'
	| 'busy';
