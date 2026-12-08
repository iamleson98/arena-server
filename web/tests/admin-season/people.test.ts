import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LichessError } from '../../src/lib/server/lichess/errors.ts';
import { decide, followUp } from '../../src/lib/features/admin/appeals/actions.server.ts';
import { appealsLoad } from '../../src/lib/features/admin/appeals/load.server.ts';
import { confirm, dismiss } from '../../src/lib/features/admin/flags/actions.server.ts';
import { flagsLoad } from '../../src/lib/features/admin/flags/load.server.ts';
import {
	approve,
	bulkApprove,
	disqualifyAction,
	reinstate,
	remove
} from '../../src/lib/features/admin/participants/actions.server.ts';
import { participantsLoad } from '../../src/lib/features/admin/participants/load.server.ts';
import {
	refresh,
	retry,
	terminate
} from '../../src/lib/features/admin/tournaments/actions.server.ts';
import { tournamentsLoad } from '../../src/lib/features/admin/tournaments/load.server.ts';
import { db } from '../../src/lib/server/db/index.ts';
import {
	appeal,
	flagReport,
	organizerIntent,
	season,
	seasonParticipant,
	tournament,
	user
} from '../../src/lib/server/db/schema.ts';
import { createSeasonTournament } from '../../src/lib/server/organizer/index.ts';
import type { MockLichess } from '../mock-lichess/server.ts';
import { withClient } from '../organizer/harness.ts';
import { createHarness, type Harness } from '../sync/harness.ts';
import {
	DAY,
	NOW,
	ORIGIN,
	SEASON,
	act,
	addPlayer,
	addSeason,
	auditActions,
	boot,
	errors,
	freshCode,
	lastAudit,
	login,
	shutdown
} from './helpers.ts';

const organizer = vi.hoisted(() => ({ ctx: null as unknown }));
vi.mock('../../src/lib/server/organizer/context.ts', () => ({
	organizerContext: () =>
		organizer.ctx ? { ok: true, ctx: organizer.ctx } : { ok: false, error: 'sync_not_running' }
}));

const ROUTE = '/admin/participants';
const admin = { roles: ['admin'], permissions: ['admin:access'] };
const loadEvent = (url: string, stepUp = true) =>
	({
		params: {},
		url: new URL(`${ORIGIN}${url}`),
		request: new Request(`${ORIGIN}${url}`),
		locals: {
			user: admin,
			session: { adminVerifiedUntil: stepUp ? Date.now() + 60_000 : null }
		}
	}) as never;

beforeEach(() => {
	boot();
	addSeason({ registration: 'approval' });
});
afterEach(() => {
	organizer.ctx = null;
	shutdown();
});

const status = (id: string) =>
	db().select().from(seasonParticipant).where(eq(seasonParticipant.userId, id)).get()?.status;

describe('participants', () => {
	const call = (run: unknown, form: Record<string, string | string[]>, token = login()) =>
		act(run as never, { route: ROUTE, form: { seasonId: SEASON, ...form }, token });

	it('lists, filters by status, band and search, and pages', () => {
		addPlayer('alice', 'pending');
		addPlayer('bob', 'active');
		addPlayer('carol', 'active');
		db()
			.update(seasonParticipant)
			.set({ band: '1200-1599' })
			.where(eq(seasonParticipant.userId, 'bob'))
			.run();
		const all = participantsLoad(loadEvent('/admin/participants'));
		expect(all.model?.rows.map((r) => r.userId)).toEqual(['alice', 'bob', 'carol']);
		expect(all.model?.counts).toEqual({ pending: 1, active: 2 });
		const byStatus = participantsLoad(loadEvent('/admin/participants?status=pending'));
		expect(byStatus.model?.rows.map((r) => r.userId)).toEqual(['alice']);
		const byBand = participantsLoad(loadEvent('/admin/participants?band=1200-1599'));
		expect(byBand.model?.rows.map((r) => r.userId)).toEqual(['bob']);
		const search = participantsLoad(loadEvent('/admin/participants?q=CAR'));
		expect(search.model?.rows.map((r) => r.userId)).toEqual(['carol']);
		const paged = participantsLoad(loadEvent('/admin/participants?size=2&page=2'));
		expect(paged.model?.rows.map((r) => r.userId)).toEqual(['carol']);
		expect(paged.model?.paging).toMatchObject({ page: 2, pageSize: 2, total: 3 });
		expect(all.bands).toContain('2000+');
	});

	it('shows an empty state before any season exists', () => {
		db().delete(season).run();
		expect(participantsLoad(loadEvent('/admin/participants')).season).toBeNull();
	});

	it('approves one pending participant, audited; a second approval changes nothing', async () => {
		addPlayer('alice', 'pending');
		expect(await call(approve, { userId: 'alice' })).toMatchObject({
			kind: 'success',
			data: { changed: true }
		});
		expect(status('alice')).toBe('active');
		expect(auditActions()).toContain('participation.approve');
		expect(await call(approve, { userId: 'alice' })).toMatchObject({
			kind: 'success',
			data: { changed: false }
		});
		expect(auditActions().filter((a) => a === 'participation.approve')).toHaveLength(1);
		addPlayer('zed', 'removed');
		const refused = await call(approve, { userId: 'zed' });
		expect(errors(refused)[0]).toMatch(/chờ duyệt/);
	});

	it('bulk-approves the selection and skips whoever is no longer pending', async () => {
		addPlayer('a', 'pending');
		addPlayer('b', 'pending');
		addPlayer('c', 'active');
		const result = await call(bulkApprove, { userId: ['a', 'b', 'c', 'a'] });
		expect(result).toMatchObject({ kind: 'success', data: { approved: 2, skipped: 1 } });
		expect(['a', 'b', 'c'].map(status)).toEqual(['active', 'active', 'active']);
		expect(auditActions().filter((a) => a === 'participation.approve')).toHaveLength(2);
		expect((await call(bulkApprove, { userId: [] })).kind).toBe('failure');
	});

	it('removes with a reason, audited; without a reason nothing happens', async () => {
		addPlayer('alice', 'active');
		const bare = await call(remove, { userId: 'alice', reason: ' ' });
		expect(bare.kind).toBe('failure');
		expect(errors(bare).join(' ')).toMatch(/lý do/);
		expect(status('alice')).toBe('active');
		const done = await call(remove, { userId: 'alice', reason: 'asked to leave' });
		expect(done).toMatchObject({ kind: 'success', data: { changed: true } });
		expect(status('alice')).toBe('removed');
		expect((lastAudit('participation.remove')?.payload as { reason: string }).reason).toBe(
			'asked to leave'
		);
		const english = await act(remove as never, {
			route: ROUTE,
			query: '?lang=en',
			form: { seasonId: SEASON, userId: 'alice', reason: '' },
			token: login()
		});
		expect(errors(english).join(' ')).toMatch(/reason/);
	});

	it('reinstates a removed player with a reason', async () => {
		addPlayer('alice', 'removed');
		expect((await call(reinstate, { userId: 'alice', reason: '' })).kind).toBe('failure');
		expect(
			await call(reinstate, { userId: 'alice', reason: 'removed by mistake' })
		).toMatchObject({
			kind: 'success',
			data: { changed: true }
		});
		expect(status('alice')).toBe('active');
		expect(auditActions()).toContain('season.reinstate');
	});

	it('disqualifies only with a fresh authenticator code, which is spent', async () => {
		addPlayer('alice', 'active');
		const form = { userId: 'alice', reason: 'engine use' };
		const noCode = await call(disqualifyAction, form);
		expect(noCode.kind).toBe('failure'); // the schema asks for the code first
		expect(errors(noCode).join(' ')).toMatch(/6 chữ số/);
		const bad = await call(disqualifyAction, { ...form, stepUpCode: '000000' });
		expect(bad).toMatchObject({ kind: 'error', status: 400, body: { code: 'invalid_code' } });
		expect(status('alice')).toBe('active');
		const code = freshCode();
		const done = await call(disqualifyAction, { ...form, stepUpCode: code });
		expect(done).toMatchObject({ kind: 'success', data: { changed: true } });
		expect(status('alice')).toBe('dq');
		expect(auditActions()).toEqual(
			expect.arrayContaining(['admin.code.success', 'season.disqualify'])
		);
		// the step is spent: the same code does not authorise a second action
		addPlayer('bob', 'active');
		const replay = await call(disqualifyAction, {
			userId: 'bob',
			reason: 'x'.repeat(5),
			stepUpCode: code
		});
		expect(replay.kind).toBe('error');
		expect(status('bob')).toBe('active');
	});

	it('refuses every mutation without a step-up, with a foreign Origin, and after the final', async () => {
		addPlayer('alice', 'pending');
		for (const run of [approve, bulkApprove, remove, reinstate, disqualifyAction]) {
			expect(await call(run, { userId: 'alice', reason: 'xxx' }, login(false))).toEqual({
				kind: 'refused',
				status: 403
			});
			expect(
				await act(run as never, {
					route: ROUTE,
					form: { seasonId: SEASON, userId: 'alice', reason: 'xxx' },
					token: login(),
					origin: 'https://evil.example'
				})
			).toEqual({ kind: 'refused', status: 403 });
		}
		expect(status('alice')).toBe('pending');
		db().update(season).set({ status: 'final' }).run();
		expect(errors(await call(approve, { userId: 'alice' }))[0]).toMatch(/đã chốt/);
	});
});

describe('participants of a season frozen for review', () => {
	beforeEach(() => {
		db()
			.update(season)
			.set({ status: 'review', frozenAt: NOW - DAY, reviewEndsAt: NOW + 5 * DAY })
			.run();
	});
	const call = (run: unknown, form: Record<string, string | string[]>) =>
		act(run as never, { route: ROUTE, form: { seasonId: SEASON, ...form }, token: login() });

	it('refuses a plain removal and an approval, and says why', async () => {
		addPlayer('alice', 'active');
		addPlayer('bob', 'pending');
		const removed = await call(remove, { userId: 'alice', reason: 'left the group' });
		expect(errors(removed)[0]).toMatch(/dùng Loại/);
		expect(status('alice')).toBe('active');
		const approved = await call(approve, { userId: 'bob' });
		expect(errors(approved)[0]).toMatch(/đóng băng/);
		expect(status('bob')).toBe('pending');
	});

	it('brings somebody back only with a reason and a fresh authenticator code', async () => {
		addPlayer('alice', 'dq');
		const form = { userId: 'alice', reason: 'appeal accepted' };
		const noCode = await call(reinstate, form);
		expect(noCode.kind).toBe('failure');
		expect(errors(noCode).join(' ')).toMatch(/6 chữ số/);
		const wrong = await call(reinstate, { ...form, stepUpCode: '000000' });
		expect(wrong).toMatchObject({ kind: 'error', body: { code: 'invalid_code' } });
		expect(status('alice')).toBe('dq');
		const code = freshCode();
		expect(await call(reinstate, { ...form, stepUpCode: code })).toMatchObject({
			kind: 'success',
			data: { changed: true }
		});
		expect(status('alice')).toBe('active');
		addPlayer('bob', 'removed');
		const replay = await call(reinstate, { userId: 'bob', reason: 'again', stepUpCode: code });
		expect(replay.kind).toBe('error'); // the step is spent
		expect(status('bob')).toBe('removed');
	});

	it('needs no code to reinstate while the season is not frozen', async () => {
		db().update(season).set({ status: 'live', frozenAt: null }).run();
		addPlayer('alice', 'removed');
		expect(await call(reinstate, { userId: 'alice', reason: 'mistake' })).toMatchObject({
			kind: 'success'
		});
	});
});

describe('tournaments', () => {
	let harness: Harness;
	let mock: MockLichess;
	beforeEach(async () => {
		harness = await createHarness();
		mock = harness.mock;
		addPlayer('alice');
		addPlayer('bob');
	});
	afterEach(() => harness.close());
	const ctx = (client = harness.client) => ({
		db: db(),
		client,
		tokens: harness.tokens,
		now: () => Date.now()
	});
	const call = (run: unknown, form: Record<string, string>, token = login()) =>
		act(run as never, { route: '/admin/tournaments', form, token });
	const spec = {
		kind: 'arena' as const,
		name: 'Blitz Arena 18/11',
		clock: { limitSeconds: 300, incrementSeconds: 0 },
		startsAt: NOW + 2 * DAY,
		minutes: 90
	};

	it('lists the mirror with the intent behind each tournament', async () => {
		const outcome = await createSeasonTournament(ctx(), { seasonId: SEASON, spec }, 'boss');
		expect(outcome.status).toBe('confirmed');
		organizer.ctx = ctx();
		const view = tournamentsLoad(loadEvent('/admin/tournaments'));
		expect(view.organizerReady).toBe(true);
		expect(view.model?.tournaments).toHaveLength(1);
		expect(view.model?.tournaments[0]).toMatchObject({
			name: 'Blitz Arena 18/11',
			createdByPortal: true,
			intent: { status: 'confirmed' }
		});
		organizer.ctx = null;
		expect(tournamentsLoad(loadEvent('/admin/tournaments')).organizerReady).toBe(false);
	});

	it('retries a failed creation once as a new intent; asking again never sends it twice', async () => {
		const refusing = withClient(harness.client, {
			createArena: () => {
				throw new LichessError('http', 'bad request', { status: 400 });
			}
		});
		const failed = await createSeasonTournament(
			ctx(refusing),
			{ seasonId: SEASON, spec },
			'boss'
		);
		expect(failed.status).toBe('failed');
		const view = tournamentsLoad(loadEvent('/admin/tournaments'));
		expect(view.model?.openIntents).toMatchObject([{ status: 'failed' }]);
		const intentId = view.model!.openIntents[0]!.id;
		organizer.ctx = ctx();
		const first = await call(retry, { intentId });
		expect(first).toMatchObject({ kind: 'success', data: { result: { status: 'confirmed' } } });
		const writes = () =>
			mock.requests.filter((r) => r.method === 'POST' && /^\/api\/tournament/.test(r.path));
		expect(writes()).toHaveLength(1);
		const again = await call(retry, { intentId });
		expect(again).toMatchObject({ kind: 'success', data: { result: { status: 'confirmed' } } });
		expect(writes()).toHaveLength(1);
		expect(db().select().from(organizerIntent).all()).toHaveLength(2);
		expect((await call(retry, { intentId: 'nope' })).kind).toBe('failure');
	});

	it('terminates with a reason audited BEFORE the request; refreshes an allow-list', async () => {
		await createSeasonTournament(
			ctx(),
			{ seasonId: SEASON, spec: { ...spec, prizeDeciding: true } },
			'boss'
		);
		const row = db().select().from(tournament).get()!;
		organizer.ctx = ctx();
		addPlayer('carol');
		const refreshed = await call(refresh, { lichessId: row.lichessId });
		expect(refreshed).toMatchObject({
			kind: 'success',
			data: { result: { status: 'confirmed' } }
		});
		expect(
			(
				await call(terminate, {
					lichessId: row.lichessId,
					reason: '',
					stepUpCode: freshCode()
				})
			).kind
		).toBe('failure');
		const done = await call(terminate, {
			lichessId: row.lichessId,
			reason: 'wrong clock',
			stepUpCode: freshCode()
		});
		expect(done).toMatchObject({ kind: 'success', data: { result: { status: 'confirmed' } } });
		const actions = auditActions();
		expect(actions.indexOf('tournament.terminate_requested')).toBeGreaterThan(-1);
		expect(actions.indexOf('tournament.terminate_requested')).toBeLessThan(
			actions.indexOf('organizer.terminate.planned')
		);
		expect(
			(lastAudit('tournament.terminate_requested')?.payload as { reason: string }).reason
		).toBe('wrong clock');
		const again = await call(terminate, {
			lichessId: row.lichessId,
			reason: 'again',
			stepUpCode: freshCode()
		});
		expect(again).toMatchObject({
			kind: 'success',
			data: { result: { status: 'refused', detail: 'already_finished' } }
		});
	});

	it('explains that the engine is not running and sends nothing', async () => {
		for (const [run, form] of [
			[retry, { intentId: 'x' }],
			[refresh, { lichessId: 'x' }],
			[terminate, { lichessId: 'x', reason: 'because', stepUpCode: freshCode() }]
		] as const) {
			const result = await call(run, form);
			expect(result).toMatchObject({
				kind: 'success',
				data: { result: { status: 'unavailable', detail: 'sync_not_running' } }
			});
		}
		expect(mock.requests.filter((r) => r.method === 'POST')).toHaveLength(0);
	});

	it('needs a step-up', async () => {
		for (const run of [retry, refresh, terminate]) {
			expect(
				await call(run, { intentId: 'x', lichessId: 'x', reason: 'xxx' }, login(false))
			).toEqual({
				kind: 'refused',
				status: 403
			});
		}
	});
});

describe('appeals', () => {
	beforeEach(() => {
		db()
			.update(season)
			.set({ status: 'review', frozenAt: NOW - DAY, reviewEndsAt: NOW + 5 * DAY })
			.run();
		addPlayer('alice', 'dq');
		db()
			.update(seasonParticipant)
			.set({ reason: 'engine' })
			.where(eq(seasonParticipant.userId, 'alice'))
			.run();
		db()
			.insert(appeal)
			.values({
				id: 'ap1',
				seasonId: SEASON,
				userId: 'alice',
				text: 'I played honestly',
				status: 'open',
				deadlineAt: NOW + 5 * DAY,
				createdAt: NOW - 2 * 3_600_000
			})
			.run();
	});
	const call = (run: unknown, form: Record<string, string>, token = login()) =>
		act(run as never, { route: '/admin/appeals', form, token });

	it('is evidence: without a step-up the page sends the admin to verify and back', () => {
		let thrown: unknown;
		try {
			appealsLoad(loadEvent('/admin/appeals', false));
		} catch (error) {
			thrown = error;
		}
		expect(thrown).toMatchObject({ status: 303 });
		expect((thrown as { location: string }).location).toMatch(/^\/admin\/verify\?returnTo=/);
	});

	it('lists the appeal with its context', () => {
		const view = appealsLoad(loadEvent('/admin/appeals'));
		expect(view.appeals).toHaveLength(1);
		expect(view.appeals[0]).toMatchObject({
			username: 'alice',
			participant: { status: 'dq', reason: 'engine' },
			proposal: null
		});
	});

	it('decides with a reply; accepting proposes a follow-up that is applied only when confirmed', async () => {
		expect((await call(decide, { appealId: 'ap1', decision: 'accept', reply: '' })).kind).toBe(
			'failure'
		);
		const accepted = await call(decide, {
			appealId: 'ap1',
			decision: 'accept',
			reply: 'We checked your games.'
		});
		expect(accepted).toMatchObject({
			kind: 'success',
			data: { followUp: 'reinstate_participant' }
		});
		expect(status('alice')).toBe('dq'); // nothing applied by the decision
		expect(auditActions()).toContain('appeal.decide');

		const view = appealsLoad(loadEvent('/admin/appeals'));
		expect(view.appeals[0]!.proposal).toMatchObject({ type: 'reinstate_participant' });
		expect(view.appeals[0]!.proposal?.before).not.toBeNull();

		const wrong = await call(followUp, { appealId: 'ap1', type: 'clear_flag' });
		expect(errors(wrong)[0]).toMatch(/đã đổi/);
		expect(status('alice')).toBe('dq');

		const done = await call(followUp, {
			appealId: 'ap1',
			type: 'reinstate_participant',
			stepUpCode: freshCode()
		});
		expect(done).toMatchObject({
			kind: 'success',
			data: { type: 'reinstate_participant', changed: true }
		});
		expect(status('alice')).toBe('active');
		expect(auditActions()).toEqual(
			expect.arrayContaining(['season.reinstate', 'appeal.follow_up'])
		);
		const again = await call(followUp, { appealId: 'ap1', type: 'reinstate_participant' });
		expect(errors(again)[0]).toMatch(/đã được xác nhận/);
		expect(appealsLoad(loadEvent('/admin/appeals')).appeals[0]).toMatchObject({
			proposal: null,
			followUpDone: true
		});
	});

	it('a reinstatement from an appeal needs the code in review, and is refused once the season is final', async () => {
		await call(decide, { appealId: 'ap1', decision: 'accept', reply: 'checked' });
		const form = { appealId: 'ap1', type: 'reinstate_participant' };
		const noCode = await call(followUp, form);
		expect(noCode.kind).toBe('failure');
		expect(errors(noCode).join(' ')).toMatch(/6 chữ số/);
		expect(await call(followUp, { ...form, stepUpCode: '000000' })).toMatchObject({
			kind: 'error',
			body: { code: 'invalid_code' }
		});
		expect(status('alice')).toBe('dq');
		db().update(season).set({ status: 'final' }).run();
		const final = await call(followUp, { ...form, stepUpCode: freshCode() });
		expect(errors(final)[0]).toMatch(/đã chốt/);
		expect(status('alice')).toBe('dq');
		expect(auditActions()).not.toContain('appeal.follow_up');
	});

	it('a double submit of the follow-up applies it once', async () => {
		await call(decide, { appealId: 'ap1', decision: 'accept', reply: 'checked' });
		const form = { appealId: 'ap1', type: 'reinstate_participant' };
		const [one, two] = await Promise.all([
			call(followUp, { ...form, stepUpCode: freshCode() }),
			call(followUp, { ...form, stepUpCode: freshCode() })
		]);
		const kinds = [one.kind, two.kind].sort();
		expect(kinds).toContain('success');
		expect(auditActions().filter((a) => a === 'appeal.follow_up')).toHaveLength(1);
		expect(auditActions().filter((a) => a === 'season.reinstate')).toHaveLength(1);
	});

	it('a Lichess flag stays binding and is said so', async () => {
		db().update(user).set({ tosViolation: true }).where(eq(user.lichessId, 'alice')).run();
		db().update(seasonParticipant).set({ status: 'active' }).run();
		await call(decide, { appealId: 'ap1', decision: 'accept', reply: 'checked' });
		const view = appealsLoad(loadEvent('/admin/appeals'));
		expect(view.appeals[0]!.proposal).toMatchObject({
			type: 'clear_flag',
			lichessFlags: ['tosViolation']
		});
		const done = await call(followUp, { appealId: 'ap1', type: 'clear_flag' });
		expect(done).toMatchObject({ kind: 'success', data: { lichessFlagStays: true } });
		expect(
			db().select().from(user).where(eq(user.lichessId, 'alice')).get()?.tosViolation
		).toBe(true);
	});

	it('rejecting proposes nothing; a decided or unknown appeal cannot be decided again', async () => {
		expect(
			await call(decide, { appealId: 'ap1', decision: 'reject', reply: 'No.' })
		).toMatchObject({
			kind: 'success',
			data: { followUp: null }
		});
		expect(appealsLoad(loadEvent('/admin/appeals')).appeals[0]!.proposal).toBeNull();
		const twice = await call(decide, { appealId: 'ap1', decision: 'accept', reply: 'Hm' });
		expect(errors(twice)[0]).toMatch(/đã được xử lý/);
		expect(errors(await call(followUp, { appealId: 'ap1', type: 'x' }))[0]).toMatch(
			/chấp nhận/
		);
		expect(errors(await call(followUp, { appealId: 'nope', type: 'x' }))[0]).toMatch(
			/khiếu nại/
		);
	});

	it('needs a step-up', async () => {
		for (const run of [decide, followUp]) {
			expect(
				await call(
					run,
					{ appealId: 'ap1', decision: 'accept', reply: 'x', type: 'x' },
					login(false)
				)
			).toEqual({ kind: 'refused', status: 403 });
		}
		expect(db().select().from(appeal).get()?.status).toBe('open');
	});
});

describe('flag reports', () => {
	beforeEach(() => {
		addPlayer('alice', 'active', SEASON, { tosViolation: true });
		db()
			.insert(flagReport)
			.values({
				id: 'sync:s:alice:tos',
				seasonId: SEASON,
				userId: 'alice',
				note: 'Lichess marked the account',
				createdBy: 'sync',
				createdAt: NOW - 3_600_000
			})
			.run();
	});
	const call = (run: unknown, form: Record<string, string>, token = login()) =>
		act(run as never, { route: '/admin/flags', form, token });

	it('lists reports with the Lichess marks beside them (evidence)', () => {
		const view = flagsLoad(loadEvent('/admin/flags'));
		expect(view.model.rows).toHaveLength(1);
		expect(view.model.rows[0]).toMatchObject({
			username: 'alice',
			tosViolation: true,
			status: 'open'
		});
		expect(() => flagsLoad(loadEvent('/admin/flags', false))).toThrow();
	});

	it('confirms or dismisses OUR report with a reason; Lichess’s mark is untouched', async () => {
		const bare = await call(dismiss, { reportId: 'sync:s:alice:tos', reason: '' });
		expect(bare.kind).toBe('failure');
		expect(
			await call(dismiss, {
				reportId: 'sync:s:alice:tos',
				reason: 'cleared by Lichess support'
			})
		).toMatchObject({
			kind: 'success',
			data: { decision: 'dismiss' }
		});
		expect(db().select().from(flagReport).get()?.status).toBe('false_positive');
		expect(
			db().select().from(user).where(eq(user.lichessId, 'alice')).get()?.tosViolation
		).toBe(true);
		const entry = lastAudit('flag.dismiss')!;
		expect(entry.actor).toBe('boss');
		expect(entry.payload).toMatchObject({
			reason: 'cleared by Lichess support',
			lichessFlags: ['tosViolation']
		});
		const again = await call(confirm, {
			reportId: 'sync:s:alice:tos',
			reason: 'second thoughts'
		});
		expect(errors(again)[0]).toMatch(/đã được xử lý/);
		expect(errors(await call(confirm, { reportId: 'ghost', reason: 'abc' }))[0]).toMatch(
			/báo cáo/
		);
	});

	it('confirm keeps the exclusion and closes the report as confirmed', async () => {
		await call(confirm, { reportId: 'sync:s:alice:tos', reason: 'agree with Lichess' });
		expect(db().select().from(flagReport).get()?.status).toBe('confirmed');
		expect(auditActions()).toContain('flag.confirm');
	});

	it('needs a step-up', async () => {
		for (const run of [confirm, dismiss]) {
			expect(
				await call(run, { reportId: 'sync:s:alice:tos', reason: 'xxx' }, login(false))
			).toEqual({
				kind: 'refused',
				status: 403
			});
		}
	});
});
