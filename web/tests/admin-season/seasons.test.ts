import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
	create,
	invite,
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
import {
	ADMIN_ACTOR,
	DAY,
	NOW,
	ORIGIN,
	SEASON,
	act,
	addSeason,
	auditActions,
	boot,
	errors,
	lastAudit,
	login,
	shutdown
} from './helpers.ts';

const ROUTE = '/admin/seasons/[id]';
const params = { id: SEASON };

beforeEach(boot);
afterEach(shutdown);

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
		expect(values.requireRulesAccepted).toBe(true);
		expect(ictLocalToUtcMs(values.startsAt)).toBeGreaterThan(NOW);
		const id = addSeason({ id: 'x', status: 'scheduled' });
		const row = db().select().from(season).where(eq(season.id, id)).get()!;
		expect(valuesFromSeason(row)).toMatchObject({ bestN: 8, name: 'Season 1' });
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
			status: 'scheduled'
		});
		expect(result.kind === 'redirect' && result.location).toBe(
			`/admin/seasons/${created[0]!.id}`
		);
		expect(auditActions()).toContain('season.create');
		expect(lastAudit('season.create')?.actor).toBe(ADMIN_ACTOR);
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
	});

	it('refuses a window that another unfinished season overlaps', async () => {
		await call(seasonForm());
		const again = await call(seasonForm());
		expect(again.kind === 'failure' && again.status).toBe(422);
		expect(errors(again)[0]).toMatch(/trùng thời gian/);
		expect(db().select().from(season).all()).toHaveLength(1);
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
			...seasonForm({ name: 'Renamed', bestN: '6' }),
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

	it('loads the overview and the form of one season, and answers 404 for an unknown one', () => {
		addSeason({ status: 'final' });
		const view = detailLoad(event('/x', params));
		expect(view.season).toMatchObject({ id: SEASON, status: 'final' });
		expect(view.values.name).toBe('Season 1');
		expect(view.invites).toEqual([]);
		expect(() => detailLoad(event('/x', { id: 'nope' }))).toThrow(
			expect.objectContaining({ status: 404 })
		);
	});
});
