import type { EligibilityItem, ParticipationView } from '../account/types.js';

// The four steps of the join flow (DESIGN section 4): sign in -> eligibility -> rules -> team,
// then done. Which step shows is derived from what the server says plus two things only the
// browser knows (the player pressed continue on the checklist, the player read the rules).

export const STEPS = ['signin', 'eligibility', 'rules', 'team'] as const;
export type StepKey = (typeof STEPS)[number];
export type FlowStage = StepKey | 'done' | 'blocked' | 'closed' | 'no_season';

export interface FlowInput {
	/** null while signed out; undefined while the first answer is still loading. */
	view: ParticipationView | null | undefined;
	/** The player pressed continue on the checklist. */
	checked: boolean;
}

/** Eligibility rows that block joining (the rules row is the next step, not a requirement). */
export const requirementsOf = (items: readonly EligibilityItem[]): EligibilityItem[] =>
	items.filter((item) => item.key !== 'rulesAccepted');

export const allPass = (items: readonly EligibilityItem[]): boolean =>
	requirementsOf(items).every((item) => item.status === 'pass');

export const anyFail = (items: readonly EligibilityItem[]): boolean =>
	requirementsOf(items).some((item) => item.status === 'fail');

export function stageOf({ view, checked }: FlowInput): FlowStage {
	if (!view) return 'signin';
	if (view.season === null) return 'no_season';
	const mine = view.participation;
	if (mine === null) {
		if (!view.season.joinable) return 'closed';
		return checked && allPass(view.eligibility) ? 'rules' : 'eligibility';
	}
	if (mine.status === 'removed' || mine.status === 'dq') return 'blocked';
	if (mine.needsReacceptance) return 'rules';
	return mine.status === 'active' && mine.inTeam ? 'done' : 'team';
}

/** The zero-based position in the stepper (`done` is past the last step). */
export const stageIndex = (stage: FlowStage): number => {
	const at = STEPS.indexOf(stage as StepKey);
	return at === -1 ? (stage === 'done' ? STEPS.length : 0) : at;
};

export type TeamState = 'awaiting_approval' | 'awaiting_team' | 'joined';

/** What step 4 says: the portal approval comes first, then the Lichess team membership. */
export function teamState(view: ParticipationView | null | undefined): TeamState {
	const mine = view?.participation;
	if (!mine || mine.status === 'pending') return 'awaiting_approval';
	return mine.inTeam ? 'joined' : 'awaiting_team';
}

/** Milliseconds after which checklist row `index` ticks in (rows appear in sequence). */
export const tickDelay = (index: number, reducedMotion: boolean, step = 220): number =>
	reducedMotion ? 0 : index * step;

/** How many checklist rows are revealed `elapsed` ms after the step opened. */
export function revealedRows(
	total: number,
	elapsed: number,
	reducedMotion: boolean,
	step = 220
): number {
	if (reducedMotion) return total;
	return Math.min(total, Math.max(0, Math.floor(elapsed / step) + 1));
}
