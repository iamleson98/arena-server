import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { disqualifyAction } from '../../src/lib/features/admin/participants/actions.server.ts';
import {
	award,
	finalise,
	pgn,
	resync,
	revoke,
	tie
} from '../../src/lib/features/admin/review/actions.server.ts';
import { reviewIndexLoad, reviewLoad } from '../../src/lib/features/admin/review/load.server.ts';
import { checklistOf } from '../../src/lib/features/admin/review/model.ts';
import { db } from '../../src/lib/server/db/index.ts';
import {
	appeal,
	season,
	seasonParticipant,
	tournament,
	tournamentGame,
	tournamentResult,
	trophy,
	user
} from '../../src/lib/server/db/schema.ts';
import { recomputeSeason } from '../../src/lib/server/standings/recompute.ts';
import { recordTieDecision } from '../../src/lib/server/standings/service.ts';
import { listState } from '../../src/lib/server/sync/state.ts';
import {
	DAY,
	ENDS_AT,
	SEASON_ID,
	T0,
	addFinalSnapshot,
	addResults,
	addTournament,
	seedRace,
	seedSeason
} from '../standings/world.ts';
import {
	ORIGIN,
	act,
	auditActions,
	boot,
	errors,
	freshCode,
	lastAudit,
	login,
	shutdown
} from './helpers.ts';

const ROUTE = '/admin/review/[seasonId]';
const params = { seasonId: SEASON_ID };
const REVIEW_NOW = ENDS_AT + 30 * DAY;
let users: string[];

beforeEach(() => {
	boot();
	vi.setSystemTime(REVIEW_NOW);
	users = seedSeason(db());
});
afterEach(shutdown);

/** In review, frozen, with a race whose re-syncs and profile checks are fresh. */
function inReview(race = true): void {
	db()
		.update(season)
		.set({ status: 'review', frozenAt: ENDS_AT, reviewEndsAt: ENDS_AT + 7 * DAY })
		.where(eq(season.id, SEASON_ID))
		.run();
	if (race) seedRace(db(), users);
	for (const id of ['t1', 't2', 't3', 't4', 't5'])
		addFinalSnapshot(db(), id, REVIEW_NOW - 600_000);
	db()
		.update(user)
		.set({ lastProfileSyncAt: REVIEW_NOW - 300_000 })
		.run();
}

/** u01 and u02 swap first and second in two races: equal points, no head-to-head games. */
function tied(): void {
	inReview(false);
	const rest = users.slice(2);
	addTournament(db(), 'a', { startsAt: T0 + 60 * DAY });
	addResults(db(), 'a', ['u01', 'u02', ...rest]);
	addTournament(db(), 'b', { startsAt: T0 + 67 * DAY });
	addResults(db(), 'b', ['u02', 'u01', ...rest]);
	addFinalSnapshot(db(), 'a', REVIEW_NOW - 600_000);
	addFinalSnapshot(db(), 'b', REVIEW_NOW - 600_000);
}

const loadEvent = (stepUp = true) =>
	({
		params,
		url: new URL(`${ORIGIN}/admin/review/${SEASON_ID}`),
		request: new Request(`${ORIGIN}/admin/review/${SEASON_ID}`),
		locals: {
			user: { roles: ['admin'], permissions: ['admin:access'] },
			session: { adminVerifiedUntil: stepUp ? Date.now() + 60_000 : null }
		}
	}) as never;

/** What the owner reviewed: the digest of the podium the page showed, carried by the finalise form. */
const digest = (): string => {
	const view = reviewLoad(loadEvent());
	return view.preview.kind === 'ok' ? view.preview.preview.digest : '';
};

const call = (run: unknown, form: Record<string, string> = {}, token = login(), query = '') =>
	act(run as never, { route: ROUTE, params, form, token, query });

const active = () =>
	db()
		.select()
		.from(trophy)
		.orderBy(trophy.rank)
		.all()
		.filter((t) => t.revokedAt === null);

describe('the review page', () => {
	it('is evidence: the hook sends a GET without a step-up to verify, and the load does too', async () => {
		expect(
			await act(reviewLoad as never, { route: ROUTE, params, token: login(false) }, 'GET')
		).toEqual({ kind: 'refused', status: 303 });
		let thrown: unknown;
		try {
			reviewLoad(loadEvent(false));
		} catch (error) {
			thrown = error;
		}
		expect(thrown).toMatchObject({ status: 303 });
		expect((thrown as { location: string }).location).toContain('/admin/verify?returnTo=');
		const served = await act(
			reviewLoad as never,
			{ route: ROUTE, params, token: login() },
			'GET'
		);
		expect(served.kind).toBe('success');
	});

	it('the index lists the seasons without evidence', () => {
		const view = reviewIndexLoad(loadEvent(false));
		expect(view.seasons.map((s) => s.id)).toEqual([SEASON_ID]);
	});

	it('shows the checklist FAILING for a season still live, with each reason', () => {
		seedRace(db(), users);
		recomputeSeason(db(), SEASON_ID, REVIEW_NOW);
		const view = reviewLoad(loadEvent());
		expect(view.preview.kind).toBe('ok');
		const preview = view.preview.kind === 'ok' ? view.preview.preview : null;
		const rows = checklistOf(preview?.blocks ?? []);
		expect(rows.find((r) => r.id === 'in_review')).toMatchObject({ ok: false });
		expect(rows.find((r) => r.id === 'frozen')).toMatchObject({ ok: false });
		expect(rows.some((r) => r.ok)).toBe(true);
		expect(view.report?.finalists.length).toBeGreaterThan(0);
	});

	it('shows the provisional podium, the finalist report with distinct opponents, and the history', () => {
		inReview();
		recomputeSeason(db(), SEASON_ID, REVIEW_NOW);
		db()
			.insert(tournamentGame)
			.values([
				{
					id: 'g1',
					tournamentId: 't1',
					whiteId: 'u01',
					blackId: 'u02',
					result: 'white',
					clocks: [30000, 30000, 29000, 29500],
					accuracy: { u01: 91.5, u02: 70 },
					fetchedAt: REVIEW_NOW
				},
				{
					id: 'g2',
					tournamentId: 't2',
					whiteId: 'u03',
					blackId: 'u01',
					result: 'draw',
					clocks: null,
					accuracy: null,
					fetchedAt: REVIEW_NOW
				}
			])
			.run();
		const view = reviewLoad(loadEvent());
		const preview = view.preview.kind === 'ok' ? view.preview.preview : null;
		expect(preview?.blocks).toEqual([]);
		expect(preview?.podium.places).toHaveLength(3);
		expect(view.report?.finalists).toHaveLength(10);
		expect(view.opponents['u01']).toBe(2);
		expect(view.names['u01']).toBe('U01');
		expect(view.history.map((h) => h.action)).toContain('podium.provisional_changed');
		const moved = view.history.find((h) => h.action === 'podium.provisional_changed');
		expect(moved?.to?.places).toHaveLength(3);
	});
});

describe('finalise', () => {
	it('shows every blocked reason, spends no code and changes nothing', async () => {
		inReview();
		db()
			.update(user)
			.set({ lastProfileSyncAt: REVIEW_NOW - 2 * 3_600_000 })
			.run();
		const result = await call(finalise, {
			digest: digest(),
			understood: 'on',
			stepUpCode: freshCode()
		});
		expect(result).toMatchObject({
			kind: 'failure',
			status: 409,
			data: { code: 'finalise_blocked' }
		});
		expect(errors(result)[0]).toMatch(/Chưa thể chốt/);
		expect(errors(result).join(' ')).toMatch(/Hồ sơ của một số người trong top 20/);
		expect(auditActions()).not.toContain('admin.code.success');
		expect(db().select().from(season).get()?.status).toBe('review');
		const english = await call(
			finalise,
			{ digest: digest(), understood: 'on', stepUpCode: freshCode() },
			login(),
			'?lang=en'
		);
		expect(errors(english).join(' ')).toMatch(/cannot be finalised yet/);
		expect(db().select().from(trophy).all()).toHaveLength(0);
	});

	it('needs the acknowledgement and a fresh authenticator code, then finalises once', async () => {
		inReview();
		const noAck = await call(finalise, { digest: digest(), stepUpCode: freshCode() });
		expect(noAck.kind).toBe('failure');
		expect(errors(noAck).join(' ')).toMatch(/xác nhận/);
		const noCode = await call(finalise, { digest: digest(), understood: 'on' });
		expect(noCode.kind).toBe('failure');
		const wrong = await call(finalise, {
			digest: digest(),
			understood: 'on',
			stepUpCode: '000000'
		});
		expect(wrong).toMatchObject({ kind: 'error', status: 400, body: { code: 'invalid_code' } });
		expect(db().select().from(season).get()?.status).toBe('review');

		const done = await call(finalise, {
			digest: digest(),
			understood: 'on',
			stepUpCode: freshCode()
		});
		expect(done).toMatchObject({ kind: 'success', data: { ok: true, trophies: 3 } });
		expect(db().select().from(season).get()?.status).toBe('final');
		expect(active().map((t) => t.rank)).toEqual([1, 2, 3]);
		expect(auditActions()).toEqual(
			expect.arrayContaining(['admin.code.success', 'season.finalise'])
		);
		expect(lastAudit('season.finalise')?.actor).toBe('boss');

		const again = await call(finalise, {
			digest: 'x',
			understood: 'on',
			stepUpCode: freshCode()
		});
		expect(errors(again)[0]).toMatch(/đã được chốt/);
		expect(active()).toHaveLength(3);
	});

	it('refuses without a step-up and with a foreign Origin', async () => {
		inReview();
		const form = { digest: digest(), understood: 'on', stepUpCode: freshCode() };
		expect(await call(finalise, form, login(false))).toEqual({ kind: 'refused', status: 403 });
		expect(
			await act(finalise as never, {
				route: ROUTE,
				params,
				form,
				token: login(),
				origin: 'https://evil.example'
			})
		).toEqual({ kind: 'refused', status: 403 });
		expect(db().select().from(season).get()?.status).toBe('review');
	});

	it('the resync button flags every scoring tournament and audits it', async () => {
		inReview();
		const result = await call(resync);
		expect(result).toMatchObject({ kind: 'success', data: { ok: true, requested: 5 } });
		expect(listState(db(), 'resync_forced:')).toHaveLength(5);
		expect(lastAudit('season.resync_requested')?.payload).toMatchObject({ requested: 5 });
		expect(await call(resync, {}, login(false))).toEqual({ kind: 'refused', status: 403 });
		const missing = await act(resync as never, {
			route: ROUTE,
			params: { seasonId: 'nope' },
			token: login()
		});
		expect(missing.kind === 'failure' && missing.status).toBe(404);
	});
});

describe('finalise is bound to the podium that was reviewed', () => {
	it('refuses, before spending the code, when a re-sync moved the podium after the page loaded', async () => {
		inReview();
		recomputeSeason(db(), SEASON_ID, REVIEW_NOW);
		const reviewed = digest();
		const shown = reviewLoad(loadEvent());
		const leader =
			shown.preview.kind === 'ok' ? shown.preview.preview.podium.places[0]!.userId : '';
		// a re-sync brings other results for the leader: the podium moves
		db()
			.update(tournamentResult)
			.set({ lichessRank: 99 })
			.where(eq(tournamentResult.userId, leader))
			.run();
		const result = await call(finalise, {
			digest: reviewed,
			understood: 'on',
			stepUpCode: freshCode()
		});
		expect(result).toMatchObject({
			kind: 'failure',
			status: 409,
			data: { code: 'podium_changed' }
		});
		expect(errors(result)[0]).toMatch(/Podium đã thay đổi/);
		expect(errors(result).length).toBeGreaterThan(1); // the new podium, place by place
		expect(auditActions()).not.toContain('admin.code.success');
		expect(db().select().from(season).get()?.status).toBe('review');
		expect(db().select().from(trophy).all()).toHaveLength(0);
		// reviewing the new podium (its digest) lets the same submit through
		const again = await call(finalise, {
			digest: digest(),
			understood: 'on',
			stepUpCode: freshCode()
		});
		expect(again.kind).toBe('success');
	});

	it('refuses when a second admin recorded a tie decision after the page loaded', async () => {
		tied();
		const reviewed = digest();
		recordTieDecision(
			db(),
			SEASON_ID,
			{ kind: 'shared', note: 'second admin' },
			'admin2',
			Date.now()
		);
		const result = await call(finalise, {
			digest: reviewed,
			understood: 'on',
			stepUpCode: freshCode()
		});
		expect(result).toMatchObject({ kind: 'failure', data: { code: 'podium_changed' } });
		expect(db().select().from(trophy).all()).toHaveLength(0);
	});

	it('refuses with no digest at all', async () => {
		inReview();
		const result = await call(finalise, {
			digest: '',
			understood: 'on',
			stepUpCode: freshCode()
		});
		expect(result).toMatchObject({ kind: 'failure', data: { code: 'podium_changed' } });
	});

	it('shows the open appeals as a failing checklist row and blocks finalising', async () => {
		inReview();
		db()
			.insert(appeal)
			.values({
				id: 'ap1',
				seasonId: SEASON_ID,
				userId: 'u02',
				text: 'please look',
				status: 'open',
				deadlineAt: REVIEW_NOW + DAY,
				createdAt: REVIEW_NOW - DAY
			})
			.run();
		const view = reviewLoad(loadEvent());
		const preview = view.preview.kind === 'ok' ? view.preview.preview : null;
		expect(preview?.blocks).toEqual(['appeals_open']);
		expect(preview?.openAppeals).toBe(1);
		expect(checklistOf(preview?.blocks ?? []).find((r) => r.id === 'appeals')).toMatchObject({
			ok: false
		});
		const blocked = await call(finalise, {
			digest: digest(),
			understood: 'on',
			stepUpCode: freshCode()
		});
		expect(errors(blocked).join(' ')).toMatch(/khiếu nại chưa được trả lời/);
		db().update(appeal).set({ status: 'rejected' }).run();
		expect(
			(await call(finalise, { digest: digest(), understood: 'on', stepUpCode: freshCode() }))
				.kind
		).toBe('success');
	});
});

describe('a tie in the top three', () => {
	it('blocks finalising until the owner records a decision, then cites it', async () => {
		tied();
		const view = reviewLoad(loadEvent());
		const preview = view.preview.kind === 'ok' ? view.preview.preview : null;
		expect(preview?.podium.ties).toHaveLength(1);
		expect(preview?.blocks).toEqual(['podium_unresolved']);

		const blocked = await call(finalise, {
			digest: digest(),
			understood: 'on',
			stepUpCode: freshCode()
		});
		expect(errors(blocked).join(' ')).toMatch(/đồng hạng/);

		const bare = await call(tie, { kind: 'shared', order: '', note: '' });
		expect(bare.kind).toBe('failure');
		const recorded = await call(tie, {
			kind: 'shared',
			order: '',
			note: 'Declared shared by the organizer'
		});
		expect(recorded).toMatchObject({ kind: 'success', data: { ok: true } });
		const ref = (recorded.kind === 'success' ? recorded.data.auditRef : 0) as number;
		expect(lastAudit('season.tie_decision')?.seq).toBe(ref);

		const after = reviewLoad(loadEvent());
		const ready = after.preview.kind === 'ok' ? after.preview.preview : null;
		expect(ready?.blocks).toEqual([]);
		expect(ready?.decision).toMatchObject({ kind: 'shared', auditRef: String(ref) });
		const done = await call(finalise, {
			digest: digest(),
			understood: 'on',
			stepUpCode: freshCode()
		});
		expect(done.kind).toBe('success');
		expect(active().map((t) => [t.userId, t.rank, t.shared])).toEqual([
			['u01', 1, true],
			['u02', 1, true],
			['u03', 3, false]
		]);
	});

	it('records a playoff result as an order of the tied players, best first', async () => {
		tied();
		const bad = await call(tie, { kind: 'playoff', order: 'u01', note: 'playoff 12 Mar' });
		expect(errors(bad)[0]).toMatch(/Dữ liệu/);
		const ok = await call(tie, { kind: 'playoff', order: 'u02,u01', note: 'playoff 12 Mar' });
		expect(ok.kind).toBe('success');
		const done = await call(finalise, {
			digest: digest(),
			understood: 'on',
			stepUpCode: freshCode()
		});
		expect(done.kind).toBe('success');
		expect(active().map((t) => [t.userId, t.rank, t.shared])).toEqual([
			['u02', 1, false],
			['u01', 2, false],
			['u03', 3, false]
		]);
	});

	it('refuses a tie decision when there is no tie, and without a step-up', async () => {
		inReview();
		const none = await call(tie, { kind: 'shared', order: '', note: 'because' });
		expect(errors(none)[0]).toMatch(/đồng hạng/);
		expect(
			await call(tie, { kind: 'shared', order: '', note: 'because' }, login(false))
		).toEqual({
			kind: 'refused',
			status: 403
		});
	});
});

describe('disqualify from the review page', () => {
	it('needs a reason and a fresh code, recomputes and leaves the audit trail', async () => {
		inReview();
		const first = reviewLoad(loadEvent());
		const leader = (
			first.preview.kind === 'ok' ? first.preview.preview.podium.places[0]?.userId : ''
		)!;
		const form = {
			seasonId: SEASON_ID,
			userId: leader,
			reason: 'engine use confirmed offline'
		};
		expect((await call(disqualifyAction, form)).kind).toBe('failure');
		const done = await call(disqualifyAction, { ...form, stepUpCode: freshCode() });
		expect(done).toMatchObject({ kind: 'success', data: { changed: true } });
		expect(
			db().select().from(seasonParticipant).where(eq(seasonParticipant.userId, leader)).get()
				?.status
		).toBe('dq');
		const next = reviewLoad(loadEvent());
		expect(
			next.preview.kind === 'ok' && next.preview.preview.podium.places.map((p) => p.userId)
		).not.toContain(leader);
		expect(next.history.map((h) => h.action)).toEqual(
			expect.arrayContaining(['season.disqualify'])
		);
	});
});

describe('finalist PGN', () => {
	it('is a POST that returns the file made from the mirror, clocks included', async () => {
		inReview();
		db()
			.insert(tournamentGame)
			.values({
				id: 'abcd1234',
				tournamentId: 't1',
				whiteId: 'u01',
				blackId: 'u02',
				result: 'white',
				clocks: [30000, 30000, 29000],
				accuracy: { u01: 91.5 },
				fetchedAt: REVIEW_NOW
			})
			.run();
		const result = await call(pgn, { userId: 'u01' });
		expect(result.kind).toBe('success');
		const data = result.kind === 'success' ? result.data : {};
		expect(data.games).toBe(1);
		expect(data.filename).toMatch(/^U01-.*\.pgn$/);
		const text = data.pgn as string;
		expect(text).toContain('[Site "https://lichess.org/abcd1234"]');
		expect(text).toContain('[White "U01"]');
		expect(text).toContain('[Result "1-0"]');
		expect(text).toContain('[WhiteAccuracy "91.5"]');
		expect(text).toContain('30000 30000 29000');
		expect(db().select().from(tournament).all().length).toBeGreaterThan(0);
		const unknown = await call(pgn, { userId: 'ghost' });
		expect(unknown.kind === 'failure' && unknown.status).toBe(404);
		expect(await call(pgn, { userId: 'u01' }, login(false))).toEqual({
			kind: 'refused',
			status: 403
		});
	});
});

describe('finalist PGN: a hostile name cannot inject tags or moves', () => {
	it('strips line breaks and tag characters from every tag value and looks up only the players in the games', async () => {
		inReview();
		db()
			.update(user)
			.set({ username: 'Evil\r\n[Result "0-1"]\n1. e4 {x}' })
			.where(eq(user.lichessId, 'u02'))
			.run();
		db()
			.insert(tournamentGame)
			.values({
				id: 'inj00001',
				tournamentId: 't1',
				whiteId: 'u01',
				blackId: 'u02',
				result: 'draw',
				clocks: null,
				accuracy: null,
				fetchedAt: REVIEW_NOW
			})
			.run();
		const result = await call(pgn, { userId: 'u01' });
		const text = (result.kind === 'success' ? result.data.pgn : '') as string;
		const lines = text.split('\n');
		const tags = lines.filter((line) => line.startsWith('['));
		expect(tags.every((line) => /^\[\w+ "(?:[^"\\\n]|\\.)*"\]$/.test(line))).toBe(true);
		expect(tags.filter((line) => line.startsWith('[Result'))).toEqual(['[Result "1/2-1/2"]']);
		expect(text).not.toMatch(/\r/);
		expect(tags.find((line) => line.startsWith('[Black'))).toBe(
			'[Black "Evil [Result \\"0-1\\" 1. e4 {x}"]'
		);
		expect(lines.some((line) => line.startsWith('1. e4'))).toBe(false);
	});
});

describe('after the final: trophies', () => {
	async function finalised(): Promise<void> {
		inReview();
		await call(finalise, { digest: digest(), understood: 'on', stepUpCode: freshCode() });
	}

	it('revokes with a reason and a fresh code, never promotes, and suggests the next player only', async () => {
		await finalised();
		const [first] = active();
		const form = { userId: first!.userId, reason: 'banned by Lichess' };
		expect((await call(revoke, form)).kind).toBe('failure');
		const done = await call(revoke, { ...form, stepUpCode: freshCode() });
		expect(done).toMatchObject({ kind: 'success', data: { rank: 1 } });
		expect(active().map((t) => t.rank)).toEqual([2, 3]);
		expect(lastAudit('trophy.revoke')?.payload).toMatchObject({ reason: 'banned by Lichess' });

		const view = reviewLoad(loadEvent());
		expect(view.suggestions).toHaveLength(1);
		expect(view.suggestions[0]).toMatchObject({ rank: 1 });
		expect(view.suggestions[0]!.userId).not.toBe(first!.userId);
		expect(view.trophies.some((t) => t.revokedAt !== null)).toBe(true);
		expect(view.watch.length).toBeGreaterThan(0);
		// the suggestion did nothing by itself
		expect(active().some((t) => t.rank === 1)).toBe(false);
	});

	it('re-awards only explicitly: a fresh code, a reason, a free place', async () => {
		await finalised();
		const [first, second] = active();
		await call(revoke, { userId: first!.userId, reason: 'forfeit', stepUpCode: freshCode() });
		const suggestion = reviewLoad(loadEvent()).suggestions[0]!;
		const form = {
			userId: suggestion.userId,
			rank: '1',
			reason: 'next in line, eligibility checked'
		};
		const noCode = await call(award, { ...form, shared: '' });
		expect(noCode.kind).toBe('failure');
		const taken = await call(award, { ...form, rank: '2', stepUpCode: freshCode() });
		expect(errors(taken)[0]).toMatch(/vẫn có người giữ/);
		const holder = await call(award, {
			...form,
			userId: second!.userId,
			stepUpCode: freshCode()
		});
		expect(errors(holder)[0]).toMatch(/đang giữ/);
		const done = await call(award, { ...form, stepUpCode: freshCode() });
		expect(done).toMatchObject({ kind: 'success', data: { rank: 1 } });
		expect(active().map((t) => [t.rank, t.userId])[0]).toEqual([1, suggestion.userId]);
		expect(lastAudit('trophy.award')?.payload).toMatchObject({ rank: 1 });
	});

	it('refuses to revoke or award without a step-up or code', async () => {
		await finalised();
		const [first] = active();
		expect(
			await call(
				revoke,
				{ userId: first!.userId, reason: 'xxx', stepUpCode: '123456' },
				login(false)
			)
		).toEqual({
			kind: 'refused',
			status: 403
		});
		expect(
			await call(
				award,
				{ userId: 'u09', rank: '1', reason: 'xxx', stepUpCode: '123456' },
				login(false)
			)
		).toEqual({
			kind: 'refused',
			status: 403
		});
		expect(active()).toHaveLength(3);
	});
});
