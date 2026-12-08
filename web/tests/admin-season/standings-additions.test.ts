import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { and, eq, isNull } from 'drizzle-orm';
import {
	appeal,
	auditLog,
	podiumWatch,
	season,
	seasonParticipant,
	trophy,
	user
} from '../../src/lib/server/db/schema.ts';
import {
	awardTrophy,
	finalisePreview,
	finaliseSeason,
	latestTieDecision,
	podiumDigest,
	recordTieDecision,
	revokeTrophy
} from '../../src/lib/server/standings/service.ts';
import {
	DAY,
	ENDS_AT,
	SEASON_ID,
	T0,
	addFinalSnapshot,
	addResults,
	addTournament,
	seedRace,
	seedSeason,
	tempDb,
	type TestDb
} from '../standings/world.ts';

const NOW = ENDS_AT + 30 * DAY;
let t: TestDb;
let users: string[];

function review(race = true): void {
	t.db
		.update(season)
		.set({ status: 'review', frozenAt: ENDS_AT, reviewEndsAt: ENDS_AT + 7 * DAY })
		.where(eq(season.id, SEASON_ID))
		.run();
	if (race) seedRace(t.db, users);
	for (const id of ['t1', 't2', 't3', 't4', 't5']) addFinalSnapshot(t.db, id, NOW - 600_000);
	t.db
		.update(user)
		.set({ lastProfileSyncAt: NOW - 300_000 })
		.run();
}

/** u01 and u02 swap first and second in two races: equal points, no head-to-head games. */
function tied(): void {
	review(false);
	const rest = users.slice(2);
	addTournament(t.db, 'a', { startsAt: T0 + 60 * DAY });
	addResults(t.db, 'a', ['u01', 'u02', ...rest]);
	addTournament(t.db, 'b', { startsAt: T0 + 67 * DAY });
	addResults(t.db, 'b', ['u02', 'u01', ...rest]);
	addFinalSnapshot(t.db, 'a', NOW - 600_000);
	addFinalSnapshot(t.db, 'b', NOW - 600_000);
}

const active = () =>
	t.db.select().from(trophy).where(isNull(trophy.revokedAt)).orderBy(trophy.rank).all();

beforeEach(() => {
	t = tempDb();
	users = seedSeason(t.db);
});
afterEach(() => t.close());

describe('finalisePreview', () => {
	it('says what finaliseSeason would say, without writing anything', () => {
		review();
		t.db
			.update(user)
			.set({ lastProfileSyncAt: NOW - 2 * 3_600_000 })
			.run();
		const before = t.db.select().from(auditLog).all().length;
		const preview = finalisePreview(t.db, SEASON_ID, NOW);
		expect(preview.kind === 'ok' && preview.preview.blocks).toEqual([
			'top_profiles_not_recent'
		]);
		expect(preview.kind === 'ok' && preview.preview.staleProfiles).toBeGreaterThan(0);
		const real = finaliseSeason(t.db, SEASON_ID, 'owner', undefined, NOW);
		expect(real.kind === 'blocked' && real.reasons).toEqual(['top_profiles_not_recent']);
		expect(t.db.select().from(auditLog).all().length).toBe(before);
	});

	it('is clear when every precondition holds, and lists the provisional podium', () => {
		review();
		const preview = finalisePreview(t.db, SEASON_ID, NOW);
		expect(preview.kind).toBe('ok');
		if (preview.kind !== 'ok') return;
		expect(preview.preview.blocks).toEqual([]);
		expect(preview.preview.podium.places).toHaveLength(3);
	});

	it('answers for unknown and final seasons', () => {
		expect(finalisePreview(t.db, 'nope', NOW)).toEqual({ kind: 'unknown_season' });
		t.db.update(season).set({ status: 'final' }).run();
		expect(finalisePreview(t.db, SEASON_ID, NOW)).toEqual({ kind: 'already_final' });
	});
});

describe('recordTieDecision', () => {
	it('refuses outside review, without a tie, and for players who are not tied', () => {
		expect(
			recordTieDecision(t.db, 'nope', { kind: 'shared', note: 'x' }, 'owner', NOW)
		).toEqual({ ok: false, error: 'unknown_season' });
		t.db.update(season).set({ status: 'live' }).run();
		expect(
			recordTieDecision(t.db, SEASON_ID, { kind: 'shared', note: 'x' }, 'owner', NOW)
		).toEqual({ ok: false, error: 'not_in_review' });
		t.db.update(season).set({ status: 'review' }).run();
		review();
		expect(
			recordTieDecision(t.db, SEASON_ID, { kind: 'shared', note: 'x' }, 'owner', NOW)
		).toEqual({ ok: false, error: 'no_tie' });
	});

	it('records shared places that finalise then cites', () => {
		tied();
		const blocked = finalisePreview(t.db, SEASON_ID, NOW);
		expect(blocked.kind === 'ok' && blocked.preview.blocks).toEqual(['podium_unresolved']);
		const recorded = recordTieDecision(
			t.db,
			SEASON_ID,
			{ kind: 'shared', note: 'organizer call' },
			'owner',
			NOW
		);
		expect(recorded.ok).toBe(true);
		const decision = latestTieDecision(t.db, SEASON_ID);
		expect(decision).toMatchObject({ kind: 'shared', userIds: ['u01', 'u02'] });
		const ready = finalisePreview(t.db, SEASON_ID, NOW);
		expect(ready.kind === 'ok' && ready.preview.blocks).toEqual([]);
		const out = finaliseSeason(t.db, SEASON_ID, 'owner', decision ?? undefined, NOW);
		expect(out.kind).toBe('ok');
		expect(active().map((x) => [x.userId, x.rank, x.shared])).toEqual([
			['u01', 1, true],
			['u02', 1, true],
			['u03', 3, false]
		]);
	});

	it('records a playoff whose tiers list every tied player exactly once', () => {
		tied();
		for (const tiers of [
			[['u01']],
			[['u01'], ['u01', 'u02']],
			[['u01'], ['u02'], ['u03']],
			[]
		]) {
			expect(
				recordTieDecision(t.db, SEASON_ID, { kind: 'playoff', tiers, note: 'x' }, 'o', NOW)
			).toEqual({ ok: false, error: 'invalid_input' });
		}
		expect(
			recordTieDecision(
				t.db,
				SEASON_ID,
				{ kind: 'playoff', tiers: [['u02'], ['u01']], note: 'playoff 12/03' },
				'owner',
				NOW
			).ok
		).toBe(true);
		const decision = latestTieDecision(t.db, SEASON_ID);
		expect(decision?.tiers).toEqual([['u02'], ['u01']]);
		expect(finaliseSeason(t.db, SEASON_ID, 'owner', decision ?? undefined, NOW).kind).toBe(
			'ok'
		);
		expect(active().map((x) => [x.userId, x.rank])).toEqual([
			['u02', 1],
			['u01', 2],
			['u03', 3]
		]);
	});
});

describe('finaliseSeason bound to the reviewed podium', () => {
	it('refuses inside its transaction when the podium is not the one reviewed', () => {
		review();
		const preview = finalisePreview(t.db, SEASON_ID, NOW);
		if (preview.kind !== 'ok') throw new Error('preview');
		const { digest, podium } = preview.preview;
		expect(finaliseSeason(t.db, SEASON_ID, 'owner', undefined, NOW, 'stale-digest')).toEqual({
			kind: 'podium_changed',
			digest
		});
		expect(t.db.select().from(trophy).all()).toHaveLength(0);
		expect(podiumDigest(podium, null)).toBe(digest);
		expect(finaliseSeason(t.db, SEASON_ID, 'owner', undefined, NOW, digest).kind).toBe('ok');
	});

	it('the digest moves with the places, the ties and the tie decision', () => {
		tied();
		const before = finalisePreview(t.db, SEASON_ID, NOW);
		recordTieDecision(t.db, SEASON_ID, { kind: 'shared', note: 'x' }, 'owner', NOW);
		const after = finalisePreview(t.db, SEASON_ID, NOW);
		if (before.kind !== 'ok' || after.kind !== 'ok') throw new Error('preview');
		expect(after.preview.digest).not.toBe(before.preview.digest);
		expect(finalisePreview(t.db, SEASON_ID, NOW)).toEqual(after);
	});

	it('is blocked by an open appeal', () => {
		review();
		t.db
			.insert(appeal)
			.values({
				id: 'a1',
				seasonId: SEASON_ID,
				userId: 'u02',
				text: 'x',
				deadlineAt: NOW,
				createdAt: NOW - DAY
			})
			.run();
		const out = finaliseSeason(t.db, SEASON_ID, 'owner', undefined, NOW);
		expect(out.kind === 'blocked' && out.reasons).toEqual(['appeals_open']);
	});
});

describe('awardTrophy', () => {
	function finalWithRevocation(): string {
		review();
		finaliseSeason(t.db, SEASON_ID, 'owner', undefined, NOW);
		const first = active()[0]!;
		revokeTrophy(t.db, SEASON_ID, first.userId, 'banned', 'owner', NOW + 1);
		return first.userId;
	}
	const award = (userId: string, rank = 1, reason = 'forfeit re-award') =>
		awardTrophy(
			t.db,
			{ seasonId: SEASON_ID, userId, rank, shared: false, reason },
			'owner',
			NOW + 2
		);

	it('re-awards a vacated place explicitly, audited, with a new podium watch', () => {
		const revoked = finalWithRevocation();
		const next = users.find((id) => !active().some((x) => x.userId === id) && id !== revoked)!;
		expect(award(next)).toEqual({ ok: true, rank: 1, shared: false });
		expect(active().map((x) => [x.userId, x.rank])[0]).toEqual([next, 1]);
		const entry = t.db
			.select()
			.from(auditLog)
			.where(eq(auditLog.action, 'trophy.award'))
			.get()!;
		expect(entry).toMatchObject({ actor: 'owner', target: next });
		expect(entry.payload).toMatchObject({ rank: 1, reason: 'forfeit re-award' });
		expect(
			t.db
				.select()
				.from(podiumWatch)
				.where(and(eq(podiumWatch.userId, next), eq(podiumWatch.rank, 1)))
				.get()
		).toBeDefined();
	});

	it('needs an active participant whom Lichess does not flag, and the next place only', () => {
		const revoked = finalWithRevocation(); // place 1 is vacant, 2 and 3 are held
		const free = users.filter((id) => !active().some((x) => x.userId === id) && id !== revoked);
		const [a, b, c] = free as [string, string, string];
		t.db
			.update(seasonParticipant)
			.set({ status: 'removed' })
			.where(eq(seasonParticipant.userId, a))
			.run();
		expect(award(a)).toEqual({ ok: false, error: 'not_active' });
		t.db.update(user).set({ tosViolation: true }).where(eq(user.lichessId, b)).run();
		expect(award(b)).toEqual({ ok: false, error: 'lichess_flagged' });
		t.db.update(user).set({ disabled: true }).where(eq(user.lichessId, c)).run();
		expect(award(c)).toEqual({ ok: false, error: 'lichess_flagged' });
		expect(active().map((x) => x.rank)).toEqual([2, 3]);
	});

	it('never awards a place worse than one behind the active holders (shared-rank aware)', () => {
		review();
		finaliseSeason(t.db, SEASON_ID, 'owner', undefined, NOW);
		const [first, second, third] = active();
		revokeTrophy(t.db, SEASON_ID, first!.userId, 'x', 'owner', NOW + 1);
		revokeTrophy(t.db, SEASON_ID, second!.userId, 'x', 'owner', NOW + 1);
		revokeTrophy(t.db, SEASON_ID, third!.userId, 'x', 'owner', NOW + 1);
		const [a, b, c] = users.filter(
			(id) => ![first, second, third].some((x) => x!.userId === id)
		) as [string, string, string];
		// nothing is held: only 1st may be awarded
		expect(award(a, 3)).toEqual({ ok: false, error: 'rank_not_next' });
		expect(award(a, 2)).toEqual({ ok: false, error: 'rank_not_next' });
		const shared = (userId: string, rank: number) =>
			awardTrophy(
				t.db,
				{ seasonId: SEASON_ID, userId, rank, shared: true, reason: 'tie' },
				'owner',
				NOW + 3
			);
		expect(shared(a, 1)).toMatchObject({ ok: true });
		expect(shared(b, 1)).toMatchObject({ ok: true });
		// two share 1st: the next place is 3rd, which is allowed
		expect(award(c, 3)).toMatchObject({ ok: true });
	});

	it('refuses a taken place, a holder, a non-participant, a bad rank and a season not final', () => {
		const revoked = finalWithRevocation();
		const second = active()[0]!;
		const next = users.find((id) => !active().some((x) => x.userId === id) && id !== revoked)!;
		expect(award(second.userId)).toEqual({ ok: false, error: 'already_holds' });
		expect(award(next, 2)).toEqual({ ok: false, error: 'rank_taken' });
		expect(award('ghost')).toEqual({ ok: false, error: 'not_participant' });
		expect(award(next, 4)).toEqual({ ok: false, error: 'invalid_input' });
		expect(award(next, 1, '  ')).toEqual({ ok: false, error: 'invalid_input' });
		t.db.update(season).set({ status: 'review' }).run();
		expect(award(next)).toEqual({ ok: false, error: 'not_final' });
		expect(
			awardTrophy(
				t.db,
				{ seasonId: 'nope', userId: next, rank: 1, shared: false, reason: 'x' },
				'o',
				NOW
			)
		).toEqual({ ok: false, error: 'unknown_season' });
		expect(active().map((x) => x.rank)).toEqual([2, 3]);
		// nothing was promoted on its own
		expect(t.db.select().from(trophy).where(eq(trophy.userId, next)).all()).toHaveLength(0);
	});
});
