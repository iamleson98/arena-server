import { describe, expect, it } from 'vitest';
import {
	allPass,
	anyFail,
	revealedRows,
	stageIndex,
	stageOf,
	teamState,
	tickDelay
} from '../../src/lib/features/join/steps.ts';
import type {
	EligibilityItem,
	ParticipationSummary,
	ParticipationView
} from '../../src/lib/features/account/types.ts';

const item = (key: EligibilityItem['key'], status: EligibilityItem['status']): EligibilityItem => ({
	key,
	status,
	need: 1,
	have: 1
});
const passing = [
	item('accountAge', 'pass'),
	item('ratedGames', 'pass'),
	item('goodStanding', 'pass'),
	item('rulesAccepted', 'unknown')
];
const mine = (over: Partial<ParticipationSummary> = {}): ParticipationSummary => ({
	status: 'active',
	band: 'B',
	bandProvisional: false,
	ratingAtJoin: 1500,
	rulesVersionAccepted: 'v1',
	needsReacceptance: false,
	inTeam: false,
	nextStep: 'participation.next.join_team',
	...over
});
const view = (over: Partial<ParticipationView> = {}): ParticipationView => ({
	serverNow: 1,
	authenticated: true,
	user: { lichessId: 'a', username: 'A', title: null },
	season: {
		id: 's',
		name: 'S',
		status: 'live',
		registration: 'open',
		startsAt: 0,
		endsAt: 2,
		reviewEndsAt: null,
		joinable: true,
		teamUrl: null
	},
	participation: null,
	profileFresh: true,
	eligibility: passing,
	rulesVersion: 'v1',
	inviteRequired: false,
	appealSeason: null,
	appealParticipant: false,
	appealOpen: false,
	appealDeadline: null,
	appeal: null,
	flagged: false,
	player: null,
	...over
});

describe('join flow stages', () => {
	it('is the sign-in step until the server knows the player', () => {
		expect(stageOf({ view: null, checked: false })).toBe('signin');
		expect(stageOf({ view: undefined, checked: true })).toBe('signin');
	});

	it('walks sign in -> eligibility -> rules -> team -> done', () => {
		expect(stageOf({ view: view(), checked: false })).toBe('eligibility');
		expect(stageOf({ view: view(), checked: true })).toBe('rules');
		expect(
			stageOf({ view: view({ participation: mine({ status: 'pending' }) }), checked: true })
		).toBe('team');
		expect(stageOf({ view: view({ participation: mine() }), checked: false })).toBe('team');
		expect(
			stageOf({ view: view({ participation: mine({ inTeam: true }) }), checked: false })
		).toBe('done');
	});

	it('does not reach the rules while a requirement fails or is unknown', () => {
		const failing = view({ eligibility: [item('accountAge', 'fail'), ...passing.slice(1)] });
		const unknown = view({ eligibility: [item('accountAge', 'unknown'), ...passing.slice(1)] });
		expect(stageOf({ view: failing, checked: true })).toBe('eligibility');
		expect(stageOf({ view: unknown, checked: true })).toBe('eligibility');
		expect(anyFail(failing.eligibility)).toBe(true);
		expect(allPass(unknown.eligibility)).toBe(false);
		expect(allPass(passing)).toBe(true);
	});

	it('goes back to the rules when a material version needs accepting again', () => {
		const v = view({ participation: mine({ inTeam: true, needsReacceptance: true }) });
		expect(stageOf({ view: v, checked: false })).toBe('rules');
	});

	it('explains the dead ends instead of leaving a blank sheet', () => {
		expect(stageOf({ view: view({ season: null }), checked: false })).toBe('no_season');
		const closed = view({ season: { ...view().season!, joinable: false } });
		expect(stageOf({ view: closed, checked: false })).toBe('closed');
		for (const status of ['removed', 'dq'] as const) {
			expect(
				stageOf({ view: view({ participation: mine({ status }) }), checked: false })
			).toBe('blocked');
		}
	});

	it('reports the stepper position', () => {
		expect(
			['signin', 'eligibility', 'rules', 'team', 'done'].map((s) => stageIndex(s as never))
		).toEqual([0, 1, 2, 3, 4]);
	});

	it('tells approval from team membership', () => {
		expect(teamState(view({ participation: mine({ status: 'pending' }) }))).toBe(
			'awaiting_approval'
		);
		expect(teamState(view({ participation: mine() }))).toBe('awaiting_team');
		expect(teamState(view({ participation: mine({ inTeam: true }) }))).toBe('joined');
		expect(teamState(null)).toBe('awaiting_approval');
	});

	it('reveals checklist rows in sequence and all at once under reduced motion', () => {
		expect([0, 1, 2].map((i) => tickDelay(i, false))).toEqual([0, 220, 440]);
		expect(tickDelay(2, true)).toBe(0);
		expect(revealedRows(3, 0, false)).toBe(1);
		expect(revealedRows(3, 230, false)).toBe(2);
		expect(revealedRows(3, 5000, false)).toBe(3);
		expect(revealedRows(3, 0, true)).toBe(3);
	});
});
