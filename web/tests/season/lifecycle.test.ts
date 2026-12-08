import { describe, expect, it } from 'vitest';
import {
	allTournamentsSettled,
	applyTransition,
	bracketPendingCount,
	canCreateTournament,
	canFinalise,
	finalise,
	nextTransition,
	type LifecycleFacts,
	type TournamentFacts
} from '../../src/lib/server/season/lifecycle.ts';
import type { Podium, SeasonState, Standings } from '../../src/lib/server/season/types.ts';
import { DAY_MS, HOUR_MS } from '../../src/lib/server/season/types.ts';
import { SEASON, T0 } from './fixtures.ts';

const END = SEASON.endsAt;
const CAP = END + 3 * HOUR_MS;

const finished = (
	id: string,
	finishedAt: number,
	lastFinalSyncAt: number | null
): TournamentFacts => ({
	id,
	status: 'finished',
	startsAt: END - 5 * HOUR_MS,
	finishedAt,
	lastFinalSyncAt
});
const other = (id: string, status: TournamentFacts['status']): TournamentFacts => ({
	id,
	status,
	startsAt: END - HOUR_MS,
	finishedAt: null,
	lastFinalSyncAt: null
});

function facts(over: Partial<LifecycleFacts> = {}): LifecycleFacts {
	return {
		season: { ...SEASON, frozenAt: null, reviewEndsAt: null },
		config: { reviewHoldDays: 7, closingCapMs: 3 * HOUR_MS },
		tournaments: [],
		top20Ids: [],
		profileCheckedAt: new Map(),
		standingsCount: 0,
		bracketPendingCount: 0,
		openAppeals: 0,
		...over
	};
}

describe('nextTransition (golden, fake clock)', () => {
	it('moves one state at a time when each deadline is due', () => {
		const f = facts();
		expect(nextTransition('scheduled', f, SEASON.startsAt - 1)).toBeNull();
		expect(nextTransition('scheduled', f, SEASON.startsAt)).toMatchObject({
			from: 'scheduled',
			to: 'live'
		});
		// A clock jump far past every deadline still only offers the next state.
		expect(nextTransition('scheduled', f, END + 100 * DAY_MS)).toMatchObject({ to: 'live' });
		expect(nextTransition('live', f, END - 1)).toBeNull();
		expect(nextTransition('live', f, END)).toMatchObject({ from: 'live', to: 'closing' });
		expect(nextTransition('final', f, END + 1000 * DAY_MS)).toBeNull();
	});

	it('walks scheduled -> live -> closing -> review in order, replaying overdue steps as no-ops', () => {
		const f = facts();
		const now = END + 10 * DAY_MS;
		let state: SeasonState = 'scheduled';
		const seen: string[] = [];
		for (let i = 0; i < 6; i++) {
			const t = nextTransition(state, f, now);
			if (!t) break;
			const applied = applyTransition(state, t);
			expect(applied).toEqual({ ok: true, state: t.to, applied: true });
			expect(applyTransition(t.to, t)).toEqual({ ok: true, state: t.to, applied: false });
			seen.push(`${t.from}>${t.to}`);
			state = t.to;
		}
		expect(seen).toEqual(['scheduled>live', 'live>closing', 'closing>review']);
		expect(state).toBe('review');
	});

	it('closes only when every tournament is over and re-synced after it finished', () => {
		const running = facts({ tournaments: [other('a', 'started')] });
		expect(nextTransition('closing', running, END + HOUR_MS)).toBeNull();
		const unsynced = facts({ tournaments: [finished('a', END + HOUR_MS, null)] });
		expect(nextTransition('closing', unsynced, END + 2 * HOUR_MS)).toBeNull();
		const stale = facts({ tournaments: [finished('a', END + HOUR_MS, END)] });
		expect(nextTransition('closing', stale, END + 2 * HOUR_MS)).toBeNull();
		const done = facts({
			tournaments: [
				finished('a', END + HOUR_MS, END + HOUR_MS + 600_000),
				other('b', 'cancelled')
			]
		});
		const now = END + 2 * HOUR_MS;
		expect(nextTransition('closing', done, now)).toEqual({
			from: 'closing',
			to: 'review',
			set: { frozenAt: now, reviewEndsAt: END + HOUR_MS + 7 * DAY_MS }
		});
	});

	it('past the closing cap a started tournament no longer holds the season open', () => {
		const stuck = facts({ tournaments: [other('a', 'started'), other('v', 'created')] });
		expect(nextTransition('closing', stuck, CAP - 1)).toBeNull();
		const t = nextTransition('closing', stuck, CAP + 1);
		expect(t).toMatchObject({ from: 'closing', to: 'review' });
		// Void-settled tournaments do not push the review window out: it runs from ends_at.
		expect(t?.set.reviewEndsAt).toBe(END + 7 * DAY_MS);
		// Finished inside the cap still needs its re-sync, even after the cap.
		const unsynced = facts({ tournaments: [finished('f', CAP, null), other('a', 'started')] });
		expect(nextTransition('closing', unsynced, CAP + DAY_MS)).toBeNull();
		const synced = facts({ tournaments: [finished('f', CAP, CAP + 1), other('a', 'started')] });
		expect(nextTransition('closing', synced, CAP + DAY_MS)).toMatchObject({
			to: 'review',
			set: { reviewEndsAt: CAP + 7 * DAY_MS }
		});
	});

	it('a tournament finished after the cap is void: it neither blocks review nor sets the window', () => {
		const late = facts({ tournaments: [finished('late', CAP + 1, null)] });
		expect(allTournamentsSettled(late, CAP + 2)).toBe(true);
		expect(nextTransition('closing', late, CAP + 2)?.set.reviewEndsAt).toBe(END + 7 * DAY_MS);
		// A tournament that starts after the season end scores 0 and is ignored.
		const after = facts({ tournaments: [{ ...other('x', 'started'), startsAt: END }] });
		expect(allTournamentsSettled(after, END + 1)).toBe(true);
	});

	it('keeps an existing freeze time and never offers review to final on its own', () => {
		const f = facts({ season: { ...SEASON, frozenAt: 5, reviewEndsAt: null } });
		expect(nextTransition('closing', f, END)?.set.frozenAt).toBe(5);
		expect(nextTransition('review', f, END + 100 * DAY_MS)).toBeNull();
	});
});

describe('applyTransition', () => {
	it('refuses a skip, a transition not in the table, and review -> final (only finalise may do it)', () => {
		expect(applyTransition('scheduled', { from: 'live', to: 'closing' })).toEqual({
			ok: false,
			error: 'skips_a_state'
		});
		expect(applyTransition('live', { from: 'live', to: 'review' })).toEqual({
			ok: false,
			error: 'not_allowed'
		});
		expect(applyTransition('review', { from: 'live', to: 'closing' })).toEqual({
			ok: true,
			state: 'review',
			applied: false
		});
		expect(applyTransition('review', { from: 'review', to: 'final' })).toEqual({
			ok: false,
			error: 'requires_finalise'
		});
		expect(applyTransition('final', { from: 'review', to: 'final' })).toEqual({
			ok: true,
			state: 'final',
			applied: false
		});
	});
});

describe('canFinalise and finalise', () => {
	const finish = END + HOUR_MS;
	const reviewEnd = finish + 7 * DAY_MS;
	const now = reviewEnd + DAY_MS;
	const good = (): LifecycleFacts =>
		facts({
			season: { ...SEASON, frozenAt: finish, reviewEndsAt: reviewEnd },
			tournaments: [finished('a', finish, now - 600_000)],
			top20Ids: ['u1', 'u2'],
			profileCheckedAt: new Map([
				['u1', now - 1000],
				['u2', now - 2000]
			]),
			standingsCount: 2
		});
	const clearPodium: Podium = { places: [], ties: [], needsPlayoff: false, ineligible: [] };
	const tiedPodium: Podium = {
		places: [],
		ties: [{ sharedPlace: 1, slots: 2, userIds: ['u1', 'u2'], pointsNum: 5 }],
		needsPlayoff: true,
		ineligible: []
	};

	it('passes when everything is fresh and the window elapsed', () => {
		expect(canFinalise(good(), now)).toEqual({ ok: true });
		expect(finalise('review', good(), clearPodium, now)).toEqual({
			kind: 'ok',
			transition: { from: 'review', to: 'final' },
			resolution: null
		});
	});

	it('is a no-op signal when already final', () => {
		expect(finalise('final', good(), clearPodium, now)).toEqual({ kind: 'already_final' });
	});

	it('blocks on each missing condition', () => {
		expect(canFinalise(good(), now, 'live')).toMatchObject({
			ok: false,
			blocks: ['not_in_review']
		});
		const blocks = (f: LifecycleFacts, at = now) => {
			const d = canFinalise(f, at);
			return d.ok ? [] : d.blocks;
		};
		expect(blocks(good(), reviewEnd - 1)).toContain('review_window_not_elapsed');
		const unfrozen = good();
		unfrozen.season = { ...unfrozen.season, frozenAt: null };
		expect(blocks(unfrozen)).toEqual(['not_frozen']);
		const short = good();
		short.season = { ...short.season, reviewEndsAt: finish + 6 * DAY_MS };
		expect(blocks(short)).toEqual(['review_window_too_short']);
		const staleSync = good();
		staleSync.tournaments = [finished('a', finish, now - HOUR_MS - 1)];
		expect(blocks(staleSync)).toEqual(['final_resync_not_recent']);
		const unsynced = good();
		unsynced.tournaments = [finished('a', finish, null)];
		expect(blocks(unsynced)).toEqual(['tournament_not_settled', 'final_resync_not_recent']);
		const pending = { ...good(), bracketPendingCount: 1 };
		expect(blocks(pending)).toEqual(['bracket_pending']);
		const appeals = { ...good(), openAppeals: 2 };
		expect(blocks(appeals)).toEqual(['appeals_open']);
	});

	it('requires every id of the CURRENT top 20, distinct and fresh within an hour', () => {
		const blocks = (f: LifecycleFacts) => {
			const d = canFinalise(f, now);
			return d.ok ? [] : d.blocks;
		};
		const stale = good();
		stale.profileCheckedAt = new Map([
			['u1', now - 1000],
			['u2', now - HOUR_MS - 1]
		]);
		expect(blocks(stale)).toEqual(['top_profiles_not_recent']);
		const unchecked = good();
		unchecked.profileCheckedAt = new Map([['u1', now - 1000]]);
		expect(blocks(unchecked)).toEqual(['top_profiles_not_checked']);
		const dup = { ...good(), top20Ids: ['u1', 'u1'] };
		expect(blocks(dup)).toEqual(['top_profiles_not_checked']);
		const missing = { ...good(), standingsCount: 25, top20Ids: ['u1', 'u2'] };
		expect(blocks(missing)).toEqual(['top_profiles_not_checked']);
		// A check from the future is not a check.
		const future = good();
		future.profileCheckedAt = new Map([
			['u1', now + 1],
			['u2', now]
		]);
		expect(blocks(future)).toEqual(['top_profiles_not_recent']);
	});

	it('blocks an unresolved podium tie unless an audited resolution covers every tied user', () => {
		const blockedOn = (r: ReturnType<typeof finalise>) =>
			r.kind === 'blocked' ? r.reasons : r.kind;
		expect(blockedOn(finalise('review', good(), tiedPodium, now))).toEqual([
			'podium_unresolved'
		]);
		const partial = { kind: 'shared' as const, auditRef: 'audit-1', userIds: ['u1'] };
		expect(blockedOn(finalise('review', good(), tiedPodium, now, partial))).toEqual([
			'podium_unresolved'
		]);
		const noAudit = { kind: 'shared' as const, auditRef: '', userIds: ['u1', 'u2'] };
		expect(blockedOn(finalise('review', good(), tiedPodium, now, noAudit))).toEqual([
			'podium_unresolved'
		]);
		const full = { kind: 'playoff' as const, auditRef: 'audit-2', userIds: ['u1', 'u2'] };
		expect(finalise('review', good(), tiedPodium, now, full)).toEqual({
			kind: 'ok',
			transition: { from: 'review', to: 'final' },
			resolution: full
		});
	});

	it('counts bracket-pending results from the standings', () => {
		const standings = {
			pointsDen: 1,
			rows: [],
			excluded: [],
			tournaments: [
				{ tournamentId: 'a', gate: null, field: 9, scale: 1, weight: 1, bracketPending: 2 },
				{ tournamentId: 'b', gate: null, field: 9, scale: 1, weight: 1, bracketPending: 1 }
			]
		} satisfies Standings;
		expect(bracketPendingCount(standings)).toBe(3);
	});
});

describe('canCreateTournament', () => {
	const season = {
		...SEASON,
		status: 'live' as const,
		closingCapMs: 3 * HOUR_MS,
		weeklyCap: 3,
		weekOffsetMs: 7 * HOUR_MS
	};

	it('allows an arena ending exactly at the cap and refuses one millisecond later', () => {
		const startsAt = END - 1000;
		const minutes = (CAP - startsAt) / 60_000;
		expect(canCreateTournament(season, { kind: 'arena', startsAt, minutes })).toEqual({
			ok: true,
			mustEndAt: CAP
		});
		expect(
			canCreateTournament(season, { kind: 'arena', startsAt: startsAt + 1, minutes })
		).toEqual({
			ok: false,
			error: 'ends_after_cap'
		});
	});

	it('computes a swiss end as rounds x (game time + interval)', () => {
		const plan = {
			kind: 'swiss' as const,
			startsAt: END - 1,
			rounds: 6,
			estimatedGameMs: 30 * 60_000,
			roundIntervalMs: 60_000
		};
		// 6 x 31 min = 186 min > 180 min + 1 ms.
		expect(canCreateTournament(season, plan)).toEqual({ ok: false, error: 'ends_after_cap' });
		expect(canCreateTournament(season, { ...plan, rounds: 5 })).toEqual({
			ok: true,
			mustEndAt: CAP
		});
	});

	it('refuses closed seasons, out-of-window starts and unusable plans without throwing', () => {
		const plan = { kind: 'arena' as const, startsAt: T0 + DAY_MS, minutes: 60 };
		expect(canCreateTournament({ ...season, status: 'closing' }, plan)).toEqual({
			ok: false,
			error: 'season_closed'
		});
		expect(canCreateTournament(season, { ...plan, startsAt: T0 - 1 })).toEqual({
			ok: false,
			error: 'starts_before_season'
		});
		expect(canCreateTournament(season, { ...plan, startsAt: END })).toEqual({
			ok: false,
			error: 'starts_after_season_end'
		});
		expect(canCreateTournament(season, { ...plan, minutes: Number.NaN })).toEqual({
			ok: false,
			error: 'invalid_plan'
		});
		expect(canCreateTournament(season, { kind: 'swiss', startsAt: T0 + DAY_MS })).toEqual({
			ok: false,
			error: 'invalid_plan'
		});
	});

	it('never schedules more than weeklyCap tournaments in one (ICT) week', () => {
		const plan = { kind: 'arena' as const, startsAt: T0 + 2 * DAY_MS, minutes: 60 };
		const sameWeek = [T0 + DAY_MS, T0 + 3 * DAY_MS, T0 + 4 * DAY_MS];
		expect(canCreateTournament(season, plan, sameWeek.slice(0, 2))).toMatchObject({ ok: true });
		expect(canCreateTournament(season, plan, sameWeek)).toEqual({
			ok: false,
			error: 'weekly_cap_reached'
		});
		// Next week's tournaments do not count.
		expect(
			canCreateTournament(season, plan, [T0 + 8 * DAY_MS, T0 + 9 * DAY_MS, T0 + 10 * DAY_MS])
		).toMatchObject({ ok: true });
	});
});
