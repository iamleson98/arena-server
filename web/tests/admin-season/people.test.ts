import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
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
import { tournamentsLoad } from '../../src/lib/features/admin/tournaments/load.server.ts';
import { db } from '../../src/lib/server/db/index.ts';
import {
	appeal,
	flagReport,
	season,
	seasonParticipant,
	tournament,
	user
} from '../../src/lib/server/db/schema.ts';
import {
	ADMIN_ACTOR,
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

const [ALICE, BOB, CAROL, ZED] = [1, 2, 3, 99];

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
afterEach(shutdown);

const status = (id: number) =>
	db().select().from(seasonParticipant).where(eq(seasonParticipant.userId, id)).get()?.status;

describe('participants', () => {
	const call = (run: unknown, form: Record<string, string | string[]>, token = login()) =>
		act(run as never, { route: ROUTE, form: { seasonId: SEASON, ...form }, token });

	it('lists, filters by status and display name, and pages', () => {
		addPlayer(ALICE, 'pending', SEASON, { displayName: 'Alice' });
		addPlayer(BOB, 'active', SEASON, { displayName: 'Bob' });
		addPlayer(CAROL, 'active', SEASON, { displayName: 'Carol' });
		const all = participantsLoad(loadEvent('/admin/participants'));
		expect(all.model?.rows.map((r) => [r.userId, r.name])).toEqual([
			[ALICE, 'Alice'],
			[BOB, 'Bob'],
			[CAROL, 'Carol']
		]);
		expect(all.model?.counts).toEqual({ pending: 1, active: 2 });
		const byStatus = participantsLoad(loadEvent('/admin/participants?status=pending'));
		expect(byStatus.model?.rows.map((r) => r.userId)).toEqual([ALICE]);
		const search = participantsLoad(loadEvent('/admin/participants?q=CAR'));
		expect(search.model?.rows.map((r) => r.userId)).toEqual([CAROL]);
		const paged = participantsLoad(loadEvent('/admin/participants?size=2&page=2'));
		expect(paged.model?.rows.map((r) => r.userId)).toEqual([CAROL]);
		expect(paged.model?.paging).toMatchObject({ page: 2, pageSize: 2, total: 3 });
	});

	it('shows an empty state before any season exists', () => {
		db().delete(season).run();
		expect(participantsLoad(loadEvent('/admin/participants')).season).toBeNull();
	});

	it('approves one pending participant, audited; a second approval changes nothing', async () => {
		addPlayer(ALICE, 'pending');
		expect(await call(approve, { userId: String(ALICE) })).toMatchObject({
			kind: 'success',
			data: { changed: true }
		});
		expect(status(ALICE)).toBe('active');
		expect(auditActions()).toContain('participation.approve');
		expect(await call(approve, { userId: String(ALICE) })).toMatchObject({
			kind: 'success',
			data: { changed: false }
		});
		expect(auditActions().filter((a) => a === 'participation.approve')).toHaveLength(1);
		addPlayer(ZED, 'removed');
		const refused = await call(approve, { userId: String(ZED) });
		expect(errors(refused)[0]).toMatch(/chờ duyệt/);
	});

	it('bulk-approves the selection and skips whoever is no longer pending', async () => {
		addPlayer(ALICE, 'pending');
		addPlayer(BOB, 'pending');
		addPlayer(CAROL, 'active');
		const result = await call(bulkApprove, { userId: ['1', '2', '3', '1'] });
		expect(result).toMatchObject({ kind: 'success', data: { approved: 2, skipped: 1 } });
		expect([ALICE, BOB, CAROL].map(status)).toEqual(['active', 'active', 'active']);
		expect(auditActions().filter((a) => a === 'participation.approve')).toHaveLength(2);
		expect((await call(bulkApprove, { userId: [] })).kind).toBe('failure');
	});

	it('removes with a reason, audited; without a reason nothing happens', async () => {
		addPlayer(ALICE, 'active');
		const bare = await call(remove, { userId: String(ALICE), reason: ' ' });
		expect(bare.kind).toBe('failure');
		expect(errors(bare).join(' ')).toMatch(/lý do/);
		expect(status(ALICE)).toBe('active');
		const done = await call(remove, { userId: String(ALICE), reason: 'asked to leave' });
		expect(done).toMatchObject({ kind: 'success', data: { changed: true } });
		expect(status(ALICE)).toBe('removed');
		expect((lastAudit('participation.remove')?.payload as { reason: string }).reason).toBe(
			'asked to leave'
		);
		const english = await act(remove as never, {
			route: ROUTE,
			query: '?lang=en',
			form: { seasonId: SEASON, userId: String(ALICE), reason: '' },
			token: login()
		});
		expect(errors(english).join(' ')).toMatch(/reason/);
	});

	it('reinstates a removed player with a reason', async () => {
		addPlayer(ALICE, 'removed');
		expect((await call(reinstate, { userId: String(ALICE), reason: '' })).kind).toBe('failure');
		expect(
			await call(reinstate, { userId: String(ALICE), reason: 'removed by mistake' })
		).toMatchObject({
			kind: 'success',
			data: { changed: true }
		});
		expect(status(ALICE)).toBe('active');
		expect(auditActions()).toContain('season.reinstate');
	});

	it('disqualifies only with a fresh authenticator code, which is spent', async () => {
		addPlayer(ALICE, 'active');
		const form = { userId: String(ALICE), reason: 'engine use' };
		const noCode = await call(disqualifyAction, form);
		expect(noCode.kind).toBe('failure'); // the schema asks for the code first
		expect(errors(noCode).join(' ')).toMatch(/6 chữ số/);
		const bad = await call(disqualifyAction, { ...form, stepUpCode: '000000' });
		expect(bad).toMatchObject({ kind: 'error', status: 400, body: { code: 'invalid_code' } });
		expect(status(ALICE)).toBe('active');
		const code = freshCode();
		const done = await call(disqualifyAction, { ...form, stepUpCode: code });
		expect(done).toMatchObject({ kind: 'success', data: { changed: true } });
		expect(status(ALICE)).toBe('dq');
		expect(auditActions()).toEqual(
			expect.arrayContaining(['admin.code.success', 'season.disqualify'])
		);
		// the step is spent: the same code does not authorise a second action
		addPlayer(BOB, 'active');
		const replay = await call(disqualifyAction, {
			userId: String(BOB),
			reason: 'x'.repeat(5),
			stepUpCode: code
		});
		expect(replay.kind).toBe('error');
		expect(status(BOB)).toBe('active');
	});

	it('refuses every mutation without a step-up, with a foreign Origin, and after the final', async () => {
		addPlayer(ALICE, 'pending');
		for (const run of [approve, bulkApprove, remove, reinstate, disqualifyAction]) {
			expect(await call(run, { userId: String(ALICE), reason: 'xxx' }, login(false))).toEqual(
				{
					kind: 'refused',
					status: 403
				}
			);
			expect(
				await act(run as never, {
					route: ROUTE,
					form: { seasonId: SEASON, userId: String(ALICE), reason: 'xxx' },
					token: login(),
					origin: 'https://evil.example'
				})
			).toEqual({ kind: 'refused', status: 403 });
		}
		expect(status(ALICE)).toBe('pending');
		db().update(season).set({ status: 'final' }).run();
		expect(errors(await call(approve, { userId: String(ALICE) }))[0]).toMatch(/đã chốt/);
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
		addPlayer(ALICE, 'active');
		addPlayer(BOB, 'pending');
		const removed = await call(remove, { userId: String(ALICE), reason: 'left the group' });
		expect(errors(removed)[0]).toMatch(/dùng Loại/);
		expect(status(ALICE)).toBe('active');
		const approved = await call(approve, { userId: String(BOB) });
		expect(errors(approved)[0]).toMatch(/đóng băng/);
		expect(status(BOB)).toBe('pending');
	});

	it('brings somebody back only with a reason and a fresh authenticator code', async () => {
		addPlayer(ALICE, 'dq');
		const form = { userId: String(ALICE), reason: 'appeal accepted' };
		const noCode = await call(reinstate, form);
		expect(noCode.kind).toBe('failure');
		expect(errors(noCode).join(' ')).toMatch(/6 chữ số/);
		const wrong = await call(reinstate, { ...form, stepUpCode: '000000' });
		expect(wrong).toMatchObject({ kind: 'error', body: { code: 'invalid_code' } });
		expect(status(ALICE)).toBe('dq');
		const code = freshCode();
		expect(await call(reinstate, { ...form, stepUpCode: code })).toMatchObject({
			kind: 'success',
			data: { changed: true }
		});
		expect(status(ALICE)).toBe('active');
		addPlayer(BOB, 'removed');
		const replay = await call(reinstate, {
			userId: String(BOB),
			reason: 'again',
			stepUpCode: code
		});
		expect(replay.kind).toBe('error'); // the step is spent
		expect(status(BOB)).toBe('removed');
	});

	it('needs no code to reinstate while the season is not frozen', async () => {
		db().update(season).set({ status: 'live', frozenAt: null }).run();
		addPlayer(ALICE, 'removed');
		expect(await call(reinstate, { userId: String(ALICE), reason: 'mistake' })).toMatchObject({
			kind: 'success'
		});
	});
});

describe('tournaments', () => {
	it('lists the tournaments of the season as the mirror holds them', () => {
		db()
			.insert(tournament)
			.values({
				id: 't1',
				lichessId: 't1',
				kind: 'arena',
				seasonId: SEASON,
				name: 'Blitz Arena 18/11',
				clock: '5+0',
				startsAt: NOW + 2 * DAY,
				status: 'created',
				createdByPortal: true
			})
			.run();
		const view = tournamentsLoad(loadEvent('/admin/tournaments'));
		expect(view.season).toMatchObject({ id: SEASON });
		expect(view.model?.tournaments).toHaveLength(1);
		expect(view.model?.tournaments[0]).toMatchObject({
			name: 'Blitz Arena 18/11',
			createdByPortal: true,
			resultRows: 0
		});
		db().delete(tournament).run();
		db().delete(season).run();
		expect(tournamentsLoad(loadEvent('/admin/tournaments'))).toMatchObject({
			season: null,
			model: null
		});
	});
});

describe('appeals', () => {
	beforeEach(() => {
		db()
			.update(season)
			.set({ status: 'review', frozenAt: NOW - DAY, reviewEndsAt: NOW + 5 * DAY })
			.run();
		addPlayer(ALICE, 'dq', SEASON, { displayName: 'Alice' });
		db()
			.update(seasonParticipant)
			.set({ reason: 'engine' })
			.where(eq(seasonParticipant.userId, ALICE))
			.run();
		db()
			.insert(appeal)
			.values({
				id: 'ap1',
				seasonId: SEASON,
				userId: ALICE,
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
			userId: ALICE,
			displayName: 'Alice',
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
		expect(status(ALICE)).toBe('dq'); // nothing applied by the decision
		expect(auditActions()).toContain('appeal.decide');

		const view = appealsLoad(loadEvent('/admin/appeals'));
		expect(view.appeals[0]!.proposal).toMatchObject({ type: 'reinstate_participant' });
		expect(view.appeals[0]!.proposal?.before).not.toBeNull();

		const wrong = await call(followUp, { appealId: 'ap1', type: 'clear_flag' });
		expect(errors(wrong)[0]).toMatch(/đã đổi/);
		expect(status(ALICE)).toBe('dq');

		const done = await call(followUp, {
			appealId: 'ap1',
			type: 'reinstate_participant',
			stepUpCode: freshCode()
		});
		expect(done).toMatchObject({
			kind: 'success',
			data: { type: 'reinstate_participant', changed: true }
		});
		expect(status(ALICE)).toBe('active');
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
		expect(status(ALICE)).toBe('dq');
		db().update(season).set({ status: 'final' }).run();
		const final = await call(followUp, { ...form, stepUpCode: freshCode() });
		expect(errors(final)[0]).toMatch(/đã chốt/);
		expect(status(ALICE)).toBe('dq');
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

	it('a disabled account stays disabled and is said so', async () => {
		db().update(user).set({ disabled: true }).where(eq(user.id, ALICE)).run();
		db().update(seasonParticipant).set({ status: 'active' }).run();
		await call(decide, { appealId: 'ap1', decision: 'accept', reply: 'checked' });
		const view = appealsLoad(loadEvent('/admin/appeals'));
		expect(view.appeals[0]!.proposal).toMatchObject({
			type: 'clear_flag',
			accountDisabled: true
		});
		const done = await call(followUp, { appealId: 'ap1', type: 'clear_flag' });
		expect(done).toMatchObject({ kind: 'success', data: { accountDisabled: true } });
		expect(db().select().from(user).where(eq(user.id, ALICE)).get()?.disabled).toBe(true);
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
		addPlayer(ALICE, 'active', SEASON, { displayName: 'Alice', disabled: true });
		db()
			.insert(flagReport)
			.values({
				id: 'r1',
				seasonId: SEASON,
				userId: ALICE,
				note: 'the account was disabled',
				createdBy: 'sync',
				createdAt: NOW - 3_600_000
			})
			.run();
	});
	const call = (run: unknown, form: Record<string, string>, token = login()) =>
		act(run as never, { route: '/admin/flags', form, token });

	it('lists reports with the disabled mark beside them (evidence)', () => {
		const view = flagsLoad(loadEvent('/admin/flags'));
		expect(view.model.rows).toHaveLength(1);
		expect(view.model.rows[0]).toMatchObject({
			userId: ALICE,
			name: 'Alice',
			disabled: true,
			status: 'open'
		});
		expect(() => flagsLoad(loadEvent('/admin/flags', false))).toThrow();
	});

	it('confirms or dismisses the report with a reason; the disabled mark is untouched', async () => {
		const bare = await call(dismiss, { reportId: 'r1', reason: '' });
		expect(bare.kind).toBe('failure');
		expect(
			await call(dismiss, {
				reportId: 'r1',
				reason: 'cleared by support'
			})
		).toMatchObject({
			kind: 'success',
			data: { decision: 'dismiss' }
		});
		expect(db().select().from(flagReport).get()?.status).toBe('false_positive');
		expect(db().select().from(user).where(eq(user.id, ALICE)).get()?.disabled).toBe(true);
		const entry = lastAudit('flag.dismiss')!;
		expect(entry.actor).toBe(ADMIN_ACTOR);
		expect(entry.payload).toMatchObject({
			reason: 'cleared by support',
			accountDisabled: true
		});
		const again = await call(confirm, {
			reportId: 'r1',
			reason: 'second thoughts'
		});
		expect(errors(again)[0]).toMatch(/đã được xử lý/);
		expect(errors(await call(confirm, { reportId: 'ghost', reason: 'abc' }))[0]).toMatch(
			/báo cáo/
		);
	});

	it('confirm keeps the exclusion and closes the report as confirmed', async () => {
		await call(confirm, { reportId: 'r1', reason: 'agree with the report' });
		expect(db().select().from(flagReport).get()?.status).toBe('confirmed');
		expect(auditActions()).toContain('flag.confirm');
	});

	it('needs a step-up', async () => {
		for (const run of [confirm, dismiss]) {
			expect(await call(run, { reportId: 'r1', reason: 'xxx' }, login(false))).toEqual({
				kind: 'refused',
				status: 403
			});
		}
	});
});
