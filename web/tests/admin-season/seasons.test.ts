import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	create,
	createTournament,
	invite,
	plan,
	revoke,
	update
} from '../../src/lib/features/admin/seasons/actions.server.ts';
import {
	defaultValues,
	valuesFromSeason
} from '../../src/lib/features/admin/seasons/form.server.ts';
import { detailLoad, listLoad, newLoad } from '../../src/lib/features/admin/seasons/load.server.ts';
import { ictLocalToUtcMs, utcMsToIctLocal } from '../../src/lib/features/admin/format.ts';
import { db } from '../../src/lib/server/db/index.ts';
import { season, seasonInvite } from '../../src/lib/server/db/schema.ts';
import { hashInviteCode } from '../../src/lib/server/seasons/index.ts';
import { TEAM_ID } from '../mock-lichess/fixtures.ts';
import type { MockLichess } from '../mock-lichess/server.ts';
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
	lastAudit,
	login,
	shutdown
} from './helpers.ts';

// The organizer's route context is the sync engine's; in these tests it is a client over the mock
// Lichess, or absent (the engine is not running).
const organizer = vi.hoisted(() => ({ ctx: null as unknown }));
vi.mock('../../src/lib/server/organizer/context.ts', () => ({
	organizerContext: () =>
		organizer.ctx ? { ok: true, ctx: organizer.ctx } : { ok: false, error: 'sync_not_running' }
}));

const ROUTE = '/admin/seasons/[id]';
const params = { id: SEASON };

beforeEach(boot);
afterEach(() => {
	organizer.ctx = null;
	shutdown();
});

const seasonForm = (over: Record<string, string> = {}) => {
	const starts = NOW + 2 * DAY;
	const base = defaultValues(NOW, null);
	const flat: Record<string, string> = {};
	for (const [key, value] of Object.entries(base)) {
		if (value === true) flat[key] = 'on';
		else if (value !== false) flat[key] = String(value);
	}
	return {
		...flat,
		name: 'Winter 2027',
		teamId: 'winter-team',
		startsAt: utcMsToIctLocal(starts),
		endsAt: utcMsToIctLocal(starts + 84 * DAY),
		...over
	};
};

describe('the season form', () => {
	it('round-trips: the defaults of the rules survive the form and the stored config', () => {
		const values = defaultValues(NOW, 'v1');
		expect(values.pointsTable).toBe('25, 18, 15, 12, 10, 8, 6, 4, 2, 1');
		expect(values.bestN).toBe(8);
		expect(values.arenaTime).toBe('20:30');
		expect(values.arenaDay3 && values.arenaDay6 && !values.arenaDay0).toBe(true);
		expect(ictLocalToUtcMs(values.startsAt)).toBeGreaterThan(NOW);
		const id = addSeason({ id: 'x', status: 'scheduled' });
		const row = db().select().from(season).where(eq(season.id, id)).get()!;
		expect(valuesFromSeason(row).bestN).toBe(8);
		expect(valuesFromSeason(row).swissWeekday).toBe('6');
	});
});

describe('create', () => {
	const call = (form: Record<string, string>, extra: Partial<Parameters<typeof act>[1]> = {}) =>
		act(create as never, { route: '/admin/seasons/new', form, token: login(), ...extra });

	it('creates a scheduled season, audits it and sends the admin to its page', async () => {
		const result = await call(seasonForm());
		expect(result.kind).toBe('redirect');
		const created = db().select().from(season).all();
		expect(created).toHaveLength(1);
		expect(created[0]).toMatchObject({
			name: 'Winter 2027',
			status: 'scheduled',
			teamId: 'winter-team'
		});
		expect(result.kind === 'redirect' && result.location).toBe(
			`/admin/seasons/${created[0]!.id}`
		);
		expect(auditActions()).toContain('season.create');
		expect(lastAudit('season.create')?.actor).toBe('boss');
	});

	it('keeps English for ?lang=en in the redirect', async () => {
		const result = await call(seasonForm(), { query: '?lang=en' });
		expect(result.kind === 'redirect' && result.location).toMatch(/\?lang=en$/);
	});

	it('answers a failed field in the page language', async () => {
		const vi_ = await call(seasonForm({ name: '' }));
		const en = await call(seasonForm({ name: '' }), { query: '?lang=en' });
		expect(vi_.kind).toBe('failure');
		expect(errors(vi_).join(' ')).toMatch(/Bắt buộc/);
		expect(errors(en).join(' ')).toMatch(/required/);
		expect(db().select().from(season).all()).toHaveLength(0);
	});

	it('lists the service issues of a config it refuses', async () => {
		const result = await call(seasonForm({ pointsTable: '1, 5, 9' }));
		expect(result.kind).toBe('failure');
		expect(errors(result)[0]).toMatch(/Một số thiết lập/);
		expect(errors(result).join(' ')).toMatch(/pointsTable/);
		const bands = await call(seasonForm({ bands: 'nonsense' }));
		expect(bands.kind).toBe('failure');
	});

	it('refuses a team that another unfinished season uses over the same period', async () => {
		await call(seasonForm());
		const again = await call(seasonForm());
		expect(again.kind === 'failure' && again.status).toBe(422);
		expect(errors(again)[0]).toMatch(/Đội Lichess/);
	});

	it('needs a step-up, a same-origin post and nothing else to be a mutation', async () => {
		expect(await call(seasonForm(), { token: login(false) })).toEqual({
			kind: 'refused',
			status: 403
		});
		expect(await call(seasonForm(), { origin: 'https://evil.example' })).toEqual({
			kind: 'refused',
			status: 403
		});
		expect(await call(seasonForm(), { token: undefined })).toEqual({
			kind: 'refused',
			status: 401
		});
		expect(db().select().from(season).all()).toHaveLength(0);
	});
});

describe('update', () => {
	const call = (form: Record<string, string>, token = login()) =>
		act(update as never, { route: ROUTE, params, form, token });

	it('edits a scheduled season fully and audits the diff', async () => {
		addSeason({ status: 'scheduled', startsAt: NOW + 3 * DAY, endsAt: NOW + 80 * DAY });
		const row = db().select().from(season).get()!;
		const form = {
			...seasonForm({ name: 'Renamed', teamId: TEAM_ID, bestN: '6' }),
			startsAt: utcMsToIctLocal(row.startsAt),
			endsAt: utcMsToIctLocal(row.endsAt)
		};
		const result = await call(form);
		expect(result).toMatchObject({ kind: 'success', data: { ok: true, changed: true } });
		expect(db().select().from(season).get()?.name).toBe('Renamed');
		expect((db().select().from(season).get()?.config as { bestN: number }).bestN).toBe(6);
		expect(
			(lastAudit('season.update')?.payload as { changes: Record<string, unknown> }).changes
		).toHaveProperty('name');
	});

	it('after the season is live only the name and a looser registration change', async () => {
		addSeason({ registration: 'approval' });
		const row = db().select().from(season).get()!;
		const form = {
			...seasonForm({ name: 'Live rename', registration: 'open', bestN: '2' }),
			startsAt: utcMsToIctLocal(row.startsAt),
			endsAt: utcMsToIctLocal(row.endsAt)
		};
		const result = await call(form);
		expect(result).toMatchObject({
			kind: 'success',
			data: { ok: true, fields: ['name', 'registration'] }
		});
		const after = db().select().from(season).get()!;
		expect(after).toMatchObject({ name: 'Live rename', registration: 'open' });
		expect(after.config).toEqual({}); // the rules of a running season did not move
		const tighter = await call({ ...form, registration: 'invite_only' });
		expect(tighter.kind).toBe('failure');
		expect(errors(tighter)[0]).toMatch(/siết chặt/);
	});

	it('refuses an unknown season and a final one', async () => {
		const missing = await act(update as never, {
			route: ROUTE,
			params: { id: 'nope' },
			form: seasonForm(),
			token: login()
		});
		expect(missing.kind === 'failure' && missing.status).toBe(404);
		addSeason({ status: 'final' });
		const final = await call(seasonForm());
		expect(errors(final)[0]).toMatch(/đã chốt/);
	});

	it('needs a step-up', async () => {
		addSeason();
		expect(await call(seasonForm(), login(false))).toEqual({ kind: 'refused', status: 403 });
	});
});

describe('invitations', () => {
	beforeEach(() => void addSeason());

	it('creates one: the code is in the answer once, only its hash is stored and audited without it', async () => {
		const result = await act(invite as never, {
			route: ROUTE,
			params,
			form: { maxUses: '5', expiresAt: '' },
			token: login()
		});
		expect(result.kind).toBe('success');
		const code = (result.kind === 'success' ? result.data.code : '') as string;
		expect(code).toMatch(/^[A-Za-z0-9_-]{16}$/);
		const stored = db().select().from(seasonInvite).all();
		expect(stored).toHaveLength(1);
		expect(stored[0]!.codeHash).toBe(hashInviteCode(code));
		expect(JSON.stringify(stored)).not.toContain(code);
		expect(JSON.stringify(db().all('select * from audit_log' as never))).not.toContain(code);
		const view = detailLoad({
			params,
			url: new URL(`${ORIGIN}/x`),
			locals: { user: { roles: ['admin'], permissions: ['admin:access'] } }
		} as never);
		expect(JSON.stringify(view)).not.toContain(code);
		expect(view.invites).toHaveLength(1);
		expect(view.invites[0]).toMatchObject({ maxUses: 5, state: 'active' });
	});

	it('refuses an expiry in the past and a malformed number', async () => {
		const past = await act(invite as never, {
			route: ROUTE,
			params,
			form: { maxUses: '', expiresAt: '2020-01-01T10:00' },
			token: login()
		});
		expect(past.kind).toBe('failure');
		const bad = await act(invite as never, {
			route: ROUTE,
			params,
			form: { maxUses: '0', expiresAt: '' },
			token: login()
		});
		expect(bad.kind === 'failure' && bad.status).toBe(400);
	});

	it('revokes with a reason that is audited; revoking twice changes nothing', async () => {
		const created = await act(invite as never, {
			route: ROUTE,
			params,
			form: { maxUses: '', expiresAt: '' },
			token: login()
		});
		const id = (created.kind === 'success' ? created.data.inviteId : '') as string;
		const call = (reason: string) =>
			act(revoke as never, {
				route: ROUTE,
				params,
				form: { inviteId: id, reason },
				token: login()
			});
		expect((await call('')).kind).toBe('failure');
		expect(await call('sent to the wrong group')).toMatchObject({
			kind: 'success',
			data: { changed: true }
		});
		expect(await call('again')).toMatchObject({ kind: 'success', data: { changed: false } });
		// the reason is in the SAME row as the revocation, and a second revoke writes nothing
		expect(auditActions().filter((a) => a === 'invite.revoke')).toHaveLength(1);
		expect(auditActions()).not.toContain('invite.revoke_reason');
		expect((lastAudit('invite.revoke')?.payload as { reason: string }).reason).toBe(
			'sent to the wrong group'
		);
		expect(db().select().from(seasonInvite).get()?.revokedAt).not.toBeNull();
	});

	it('needs a step-up', async () => {
		expect(
			await act(invite as never, { route: ROUTE, params, form: {}, token: login(false) })
		).toEqual({ kind: 'refused', status: 403 });
	});
});

describe('loads', () => {
	const event = (url = '/x', params_: Record<string, string> = {}) =>
		({
			params: params_,
			url: new URL(`${ORIGIN}${url}`),
			locals: { user: { roles: ['admin'], permissions: ['admin:access'] }, session: null }
		}) as never;

	it('lists seasons with the next automatic step and renders the new form with defaults', () => {
		addSeason({ status: 'scheduled', startsAt: NOW + 2 * DAY, endsAt: NOW + 60 * DAY });
		const list = listLoad(event());
		expect(list.seasons).toHaveLength(1);
		expect(list.seasons[0]!.next).toMatchObject({ to: 'live', automatic: true });
		expect(newLoad(event()).values.bestN).toBe(8);
	});

	it('plans the schedule: Wednesday and Saturday arenas and the final swiss, dated and dry-run', () => {
		addSeason({ status: 'scheduled', startsAt: NOW + DAY, endsAt: NOW + 60 * DAY });
		addPlayer('p1');
		const view = detailLoad(event('/x', params));
		const planner = view.planner;
		expect(planner.creatable).toBe(true);
		expect(planner.rows.length).toBeGreaterThan(8);
		const arenas = planner.rows.filter((row) => row.kind === 'arena');
		const swiss = planner.rows.filter((row) => row.kind === 'swiss');
		expect(swiss).toHaveLength(1);
		expect(arenas.length).toBeGreaterThan(6);
		for (const arena of arenas) {
			const ict = new Date(arena.startsAt + 7 * 3_600_000);
			expect([3, 6]).toContain(ict.getUTCDay());
			expect(ict.getUTCHours() * 60 + ict.getUTCMinutes()).toBe(20 * 60 + 30);
		}
		expect(planner.dryRun.checks).toHaveLength(planner.rows.length);
		expect(planner.dryRun.quota.perDay).toBe(12);
		expect(planner.dryRun.weeks.every((week) => week.count <= week.cap)).toBe(true);
	});

	it('shows no planner rows for a final season', () => {
		addSeason({ status: 'final' });
		expect(detailLoad(event('/x', params)).planner).toMatchObject({
			creatable: false,
			rows: []
		});
	});
});

describe('the planner: dry run and creation against the mock Lichess', () => {
	let harness: Harness;
	let mock: MockLichess;
	beforeEach(async () => {
		harness = await createHarness();
		mock = harness.mock;
		organizer.ctx = {
			db: db(),
			client: harness.client,
			tokens: harness.tokens,
			now: () => Date.now()
		};
		addSeason({ status: 'live', startsAt: NOW - DAY, endsAt: NOW + 40 * DAY });
		addPlayer('alice');
		addPlayer('bob');
	});
	afterEach(async () => {
		await harness.close();
	});

	const planned = () => {
		const view = detailLoad({
			params,
			url: new URL(`${ORIGIN}/x`),
			locals: { user: { roles: ['admin'], permissions: ['admin:access'] }, session: null }
		} as never);
		return view.planner.rows;
	};
	const rowJson = (row: ReturnType<typeof planned>[number]) => {
		const { key: _k, createOnDay: _d, endsAt: _e, ...rest } = row;
		return JSON.stringify(rest);
	};
	const send = (row: ReturnType<typeof planned>[number]) =>
		act(createTournament as never, {
			route: ROUTE,
			params,
			form: { row: rowJson(row) },
			token: login()
		});
	const writes = () =>
		mock.requests.filter(
			(r) => r.method === 'POST' && /^\/api\/(tournament|swiss)/.test(r.path)
		);

	it('a dry run of the rows as edited says what creating them would do and writes nothing', async () => {
		const rows = planned();
		const before = writes().length;
		const body = rows.map((row) => JSON.parse(rowJson(row)) as Record<string, unknown>);
		body[0]!.startsAt = NOW - 3_600_000; // already past: that row is flagged, the others are not
		const result = await act(plan as never, {
			route: ROUTE,
			params,
			form: { rows: JSON.stringify(body) },
			token: login()
		});
		expect(result.kind).toBe('success');
		const dry = (result.kind === 'success' ? result.data.dryRun : null) as {
			checks: { key: string; errors: string[] }[];
		};
		expect(dry.checks[0]!.errors).toContain('starts_in_past');
		expect(dry.checks.slice(1).every((c) => c.errors.length === 0)).toBe(true);
		expect(writes().length).toBe(before);
		expect(auditActions().filter((a) => a.startsWith('organizer.'))).toHaveLength(0);
	});

	it('creates a row once: sending it again never duplicates it', async () => {
		const [row] = planned();
		const first = await send(row!);
		expect(first).toMatchObject({ kind: 'success', data: { result: { status: 'confirmed' } } });
		const sent = writes().length;
		expect(sent).toBe(1);
		const again = await send(row!);
		expect(again).toMatchObject({ kind: 'success', data: { result: { status: 'confirmed' } } });
		expect(writes().length).toBe(sent);
		expect(auditActions().filter((a) => a === 'organizer.create_arena.planned')).toHaveLength(
			1
		);
		// the planner no longer proposes what exists
		expect(planned().some((r) => r.key === row!.key)).toBe(false);
	});

	it('answers a refused row with its reasons, not a failure of the request', async () => {
		const [row] = planned();
		const result = await act(createTournament as never, {
			route: ROUTE,
			params,
			form: {
				row: JSON.stringify({ ...JSON.parse(rowJson(row!)), startsAt: NOW - 3_600_000 })
			},
			token: login()
		});
		expect(result).toMatchObject({
			kind: 'success',
			data: { result: { status: 'refused' } }
		});
		expect(result.kind === 'success' && JSON.stringify(result.data.result)).toContain(
			'starts_in_past'
		);
		expect(writes()).toHaveLength(0);
	});

	it('says so when the sync engine is not running, and sends nothing', async () => {
		organizer.ctx = null;
		const [row] = planned();
		const result = await send(row!);
		expect(result).toMatchObject({
			kind: 'success',
			data: { result: { status: 'unavailable', detail: 'sync_not_running' } }
		});
		expect(writes()).toHaveLength(0);
	});

	it('needs a step-up for the dry run and for every creation', async () => {
		const [row] = planned();
		for (const run of [plan, createTournament]) {
			expect(
				await act(run as never, {
					route: ROUTE,
					params,
					form: { row: rowJson(row!), rows: '[]' },
					token: login(false)
				})
			).toEqual({ kind: 'refused', status: 403 });
		}
		expect(writes()).toHaveLength(0);
	});
});
