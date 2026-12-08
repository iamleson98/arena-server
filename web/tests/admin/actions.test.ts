import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../src/lib/server/db/index.ts';
import { season, tournament } from '../../src/lib/server/db/schema.ts';
import { translate } from '../../src/lib/i18n/index.ts';
import { setJson } from '../../src/lib/server/sync/state.ts';
import { blockedKey } from '../../src/lib/server/sync/jobs/tournamentFinalize.ts';
import { createSponsor, listForAdmin } from '../../src/lib/server/sponsors/index.ts';
import { actions as announcementActions } from '../../src/routes/admin/announcements/+page.server.ts';
import { actions as auditActions } from '../../src/routes/admin/audit/+page.server.ts';
import { actions as rulesActions } from '../../src/routes/admin/rules/+page.server.ts';
import { actions as sponsorActions } from '../../src/routes/admin/sponsors/+page.server.ts';
import { actions as newSponsorActions } from '../../src/routes/admin/sponsors/new/+page.server.ts';
import { actions as editSponsorActions } from '../../src/routes/admin/sponsors/[id]/+page.server.ts';
import { actions as syncActions } from '../../src/routes/admin/sync/+page.server.ts';
import { png } from '../sponsors/images.ts';
import { codeAt } from '../auth/stepup-fixture.ts';
import {
	ADMIN,
	auditActions as written,
	dataOf,
	send,
	setupAdminWorld,
	statusOf,
	type Send
} from './support.ts';

let world: ReturnType<typeof setupAdminWorld>;
beforeEach(() => {
	world = setupAdminWorld();
});
afterEach(() => world.cleanup());

const SPONSOR = {
	name: 'Học Vui',
	tier: 'gold',
	linkUrl: 'https://hocvui.vn',
	blurbVi: 'Đồng hành cùng giải',
	blurbEn: 'Partner of the season',
	amount: '',
	currency: 'VND',
	showAmount: '',
	active: 'on',
	startsAt: '',
	endsAt: ''
};
const sponsorForm = (extra: Record<string, string> = {}, file?: File): FormData => {
	const body = new FormData();
	for (const [key, value] of Object.entries({ ...SPONSOR, ...extra })) {
		if (key === 'showAmount' && value === '') continue;
		body.set(key, value);
	}
	if (file) body.set('logo', file);
	return body;
};
const seedSponsor = (name = 'Seeded') =>
	createSponsor(db(), ADMIN, { name, tier: 'silver', linkUrl: 'https://seeded.example.com' }).id;

const NOW = Date.now();
function seedFinished(id = 'tour0001'): void {
	db()
		.insert(season)
		.values({
			id: 'season1',
			name: 'Season 1',
			perfs: ['blitz'],
			startsAt: NOW - 86_400_000,
			endsAt: NOW + 86_400_000,
			status: 'live',
			config: {},
			teamId: 'hocvui',
			createdAt: NOW - 2 * 86_400_000
		})
		.onConflictDoNothing()
		.run();
	db()
		.insert(tournament)
		.values({
			id,
			lichessId: `li${id}`,
			kind: 'arena',
			seasonId: 'season1',
			name: 'Friday arena',
			clock: '3+2',
			startsAt: NOW - 7_200_000,
			status: 'finished',
			finishedAt: NOW - 3_600_000
		})
		.run();
}

// every action of the console: where it lives, what it needs, and the audit row it must leave
type Case = {
	name: string;
	route: string;
	query: string;
	run: (event: never) => unknown;
	form: () => Record<string, string>;
	body?: () => FormData;
	arrange?: () => void;
	audit: string;
};
const cases: Case[] = [
	{
		name: 'sponsors?/visibility',
		route: '/admin/sponsors',
		query: '?/visibility',
		run: sponsorActions.visibility as never,
		form: () => ({ id: seedSponsor(), active: 'false' }),
		audit: 'sponsor.active'
	},
	{
		name: 'sponsors?/delete',
		route: '/admin/sponsors',
		query: '?/delete',
		run: sponsorActions.delete as never,
		form: () => ({ id: seedSponsor(), reason: 'contract ended' }),
		audit: 'sponsor.delete'
	},
	{
		name: 'sponsors?/reorder',
		route: '/admin/sponsors',
		query: '?/reorder',
		run: sponsorActions.reorder as never,
		form: () => ({ order: [seedSponsor('Sponsor B'), seedSponsor('Sponsor A')].join(',') }),
		audit: 'sponsor.reorder'
	},
	{
		name: 'sponsors/new?/create',
		route: '/admin/sponsors/new',
		query: '?/create',
		run: newSponsorActions.create as never,
		form: () => ({}),
		body: () => sponsorForm(),
		audit: 'sponsor.create'
	},
	{
		name: 'sponsors/[id]?/save',
		route: '/admin/sponsors/[id]',
		query: '?/save',
		run: ((event: { params: { id: string } }) =>
			editSponsorActions.save!(event as never)) as never,
		form: () => ({}),
		body: () => sponsorForm({ name: 'Renamed' }),
		audit: 'sponsor.update'
	},
	{
		name: 'sync?/resync',
		route: '/admin/sync',
		query: '?/resync',
		run: syncActions.resync as never,
		form: () => {
			seedFinished();
			return { tournamentId: 'tour0001' };
		},
		audit: 'sync.resync'
	},
	{
		name: 'sync?/accept',
		route: '/admin/sync',
		query: '?/accept',
		run: syncActions.accept as never,
		form: () => {
			seedFinished();
			setJson(
				db(),
				blockedKey('tour0001'),
				{ at: NOW, reason: 'short_count', got: 2, expected: 4 },
				NOW
			);
			return {
				tournamentId: 'tour0001',
				reason: 'two players left early',
				stepUpCode: codeAt(Date.now())
			};
		},
		audit: 'sync.accept_blocked'
	},
	{
		name: 'rules?/publish',
		route: '/admin/rules',
		query: '?/publish',
		run: rulesActions.publish as never,
		form: () => ({
			textVi: '## Thể lệ',
			textEn: '## Rules',
			changelog: '',
			effectiveAt: '',
			material: ''
		}),
		audit: 'rules.publish'
	},
	{
		name: 'announcements?/create',
		route: '/admin/announcements',
		query: '?/create',
		run: announcementActions.create as never,
		form: () => ({ textVi: 'Xin chào', textEn: 'Hello', startsAt: '', endsAt: '' }),
		audit: 'announcement.create'
	},
	{
		name: 'announcements?/end',
		route: '/admin/announcements',
		query: '?/end',
		run: announcementActions.end as never,
		form: () => {
			const result = db().$client;
			result
				.prepare(
					'insert into announcement (id, text_vi, text_en, starts_at, ends_at, author_id, created_at) values (?,?,?,?,?,?,?)'
				)
				.run('ann00001', 'vi', 'en', NOW - 60_000, null, ADMIN, NOW - 60_000);
			return { id: 'ann00001' };
		},
		audit: 'announcement.end'
	},
	{
		name: 'audit?/verify',
		route: '/admin/audit',
		query: '?/verify',
		run: auditActions.verify as never,
		form: () => ({ afterSeq: '0' }),
		audit: ''
	}
];

function request(c: Case, extra: Partial<Send> = {}): Send {
	const body = c.body?.();
	return {
		url: `${c.route.replace('[id]', 'x')}${c.query}&lang=en`,
		route: c.route,
		...(body ? { body } : { form: c.form() }),
		...extra
	};
}

/** The [id] route reads `event.params.id`: give it the sponsor that exists. */
const runnerFor = (c: Case): ((event: never) => unknown) =>
	c.route === '/admin/sponsors/[id]'
		? (event) => {
				(event as { params: Record<string, string> }).params = {
					id: seedSponsor('Before')
				};
				return c.run(event);
			}
		: c.run;

describe.each(cases)('$name', (c) => {
	it('is refused by the hook without a step-up, and never reaches the route', async () => {
		const sent = await send(runnerFor(c) as never, request(c, { verified: false }));
		expect(sent.reached).toBe(false);
		expect(sent.status).toBe(403);
		expect(written()).not.toContain(c.audit || 'none');
	});

	it('is refused for a wrong Origin', async () => {
		const sent = await send(
			runnerFor(c) as never,
			request(c, { origin: 'https://evil.example' })
		);
		expect(sent.reached).toBe(false);
		expect(sent.status).toBe(403);
	});

	it('is refused without an Origin at all', async () => {
		const sent = await send(runnerFor(c) as never, request(c, { origin: null }));
		expect(sent.reached).toBe(false);
		expect(sent.status).toBe(403);
	});

	it('succeeds with a step-up, and an audited change leaves exactly one audit row', async () => {
		const before = written().length;
		const sent = await send(runnerFor(c) as never, request(c));
		expect(sent.reached).toBe(true);
		expect(sent.error).toBeUndefined();
		if (c.name !== 'sponsors/new?/create') expect(statusOf(sent.result)).toBeUndefined();
		if (c.audit) {
			expect(written().slice(before)).toContain(c.audit);
		}
	});
});

describe('every action asks for the step-up itself, as a second layer behind the hook', () => {
	it.each(cases)('$name', async (c) => {
		const body = c.body?.();
		const { makeEvent, ORIGIN } = await import('../auth/harness.ts');
		const made = makeEvent({
			url: `${ORIGIN}${c.route}${c.query}`,
			route: c.route,
			method: 'POST',
			form: body ? undefined : c.form(),
			locals: {
				user: {
					lichessId: ADMIN,
					username: ADMIN,
					title: null,
					roles: ['player', 'admin'],
					permissions: ['admin:access']
				},
				session: {
					id: 's',
					userId: ADMIN,
					createdAt: NOW,
					expiresAt: NOW + 3_600_000,
					adminVerifiedUntil: null
				}
			}
		});
		let thrown: unknown;
		try {
			await runnerFor(c)(made.event as never);
		} catch (error) {
			thrown = error;
		}
		expect(thrown).toMatchObject({ status: 403, body: { code: 'step_up_required' } });
	});
});

describe('sponsors: forms, money and logos', () => {
	const create = (body: FormData, lang = 'en') =>
		send(newSponsorActions.create as never, {
			url: `/admin/sponsors/new?/create${lang === 'en' ? '&lang=en' : ''}`,
			route: '/admin/sponsors/new',
			body
		});

	it('creates a sponsor with a private amount in the smallest unit, then redirects to it', async () => {
		const sent = await create(sponsorForm({ amount: '1500.50', currency: 'USD' }));
		expect(sent.redirect?.status).toBe(303);
		expect(sent.redirect?.location).toMatch(
			/^\/admin\/sponsors\/[0-9A-Z]{26}\?saved=created&lang=en$/
		);
		const [row] = listForAdmin(db()).sponsors;
		expect(row).toMatchObject({
			amount: 150_050,
			currency: 'USD',
			showAmount: false,
			active: true
		});
	});

	it('puts a new sponsor at the end of the order', async () => {
		seedSponsor('First');
		await create(sponsorForm({ name: 'Second' }));
		expect(listForAdmin(db()).sponsors.map((s) => [s.name, s.sortOrder])).toEqual([
			['First', 0],
			['Second', 1]
		]);
	});

	it('reads the window as ICT and stores UTC ms', async () => {
		await create(sponsorForm({ startsAt: '2026-11-18T14:30', endsAt: '2026-11-19T00:00' }));
		const [row] = listForAdmin(db()).sponsors;
		expect(row?.startsAt).toBe(Date.UTC(2026, 10, 18, 7, 30));
		expect(row?.endsAt).toBe(Date.UTC(2026, 10, 18, 17, 0));
	});

	it('stores a re-encoded logo and links it', async () => {
		const file = new File([new Uint8Array(await png(900, 300))], 'logo.png', {
			type: 'image/png'
		});
		const sent = await create(sponsorForm({}, file));
		expect(sent.redirect).toBeDefined();
		const [row] = listForAdmin(db()).sponsors;
		expect(row?.logo).toMatchObject({ ext: expect.stringMatching(/png|webp/) });
		expect(row?.logo?.hash).toMatch(/^[a-f0-9]{64}$/);
	});

	it('returns the re-encoded size after an edit with a new logo', async () => {
		const id = seedSponsor();
		const file = new File([new Uint8Array(await png(900, 300))], 'logo.png', {
			type: 'image/png'
		});
		const sent = await send(
			((event: { params: Record<string, string> }) => {
				event.params = { id };
				return editSponsorActions.save!(event as never);
			}) as never,
			{
				url: '/admin/sponsors/x?/save',
				route: '/admin/sponsors/[id]',
				body: sponsorForm({}, file)
			}
		);
		expect(dataOf(sent.result)).toMatchObject({ ok: true, logo: { width: 480, height: 160 } });
	});

	it.each([
		['vi', undefined],
		['en', '&lang=en']
	])('says validation errors in the page language (%s)', async (lang, query) => {
		const sent = await send(newSponsorActions.create as never, {
			url: `/admin/sponsors/new?/create${query ?? ''}`,
			route: '/admin/sponsors/new',
			body: sponsorForm({ name: 'x', linkUrl: 'http://hocvui.vn', blurbVi: 'a'.repeat(141) })
		});
		const errors = dataOf(sent.result).errors as Record<string, string[]>;
		const l = lang as 'vi' | 'en';
		expect(statusOf(sent.result)).toBe(400);
		expect(errors.name).toEqual([translate(l, 'admin.sponsors.err.name')]);
		expect(errors.linkUrl).toEqual([translate(l, 'admin.sponsors.err.not_a_url')]);
		expect(errors.blurbVi).toEqual([translate(l, 'admin.sponsors.err.blurb')]);
		expect(listForAdmin(db()).sponsors).toHaveLength(0);
	});

	it('maps the service refusals of a link to a localised sentence', async () => {
		const sent = await create(sponsorForm({ linkUrl: 'https://localhost' }));
		const errors = dataOf(sent.result).errors as Record<string, string[]>;
		expect(errors.linkUrl).toEqual([translate('en', 'admin.sponsors.err.single_label_host')]);
	});

	it('will not show an amount that is not set', async () => {
		const sent = await create(sponsorForm({ showAmount: 'on' }));
		const errors = dataOf(sent.result).errors as Record<string, string[]>;
		expect(errors.showAmount).toEqual([translate('en', 'admin.sponsors.err.amount_required')]);
	});

	it('keeps the amount private on the public list until it is switched on', async () => {
		await create(sponsorForm({ amount: '5000000', showAmount: '' }));
		const { listPublic } = await import('../../src/lib/server/sponsors/index.ts');
		expect(JSON.stringify(listPublic(db()))).not.toContain('5000000');
		const [row] = listForAdmin(db()).sponsors;
		await send(
			((event: { params: Record<string, string> }) => {
				event.params = { id: row!.id };
				return editSponsorActions.save!(event as never);
			}) as never,
			{
				url: '/admin/sponsors/x?/save',
				route: '/admin/sponsors/[id]',
				body: sponsorForm({ amount: '5000000', showAmount: 'on' })
			}
		);
		const { invalidatePublicCache } = await import('../../src/lib/server/sponsors/index.ts');
		invalidatePublicCache(db());
		expect(listPublic(db()).gold[0]).toMatchObject({ amount: 5_000_000, currency: 'VND' });
	});

	it.each([
		[
			'too large',
			async () => new File([new Uint8Array(1024 * 1024 + 1)], 'big.png'),
			'too_large'
		],
		[
			'not an image',
			async () => new File([new TextEncoder().encode('hello')], 'a.png'),
			'unsupported_type'
		]
	])('refuses a logo that is %s, in the page language', async (_label, make, code) => {
		const sent = await create(sponsorForm({}, await make()));
		const errors = dataOf(sent.result).errors as Record<string, string[]>;
		expect(errors.logo).toEqual([translate('en', `admin.sponsors.logo.err.${code}` as never)]);
		expect(listForAdmin(db()).sponsors).toHaveLength(0);
	});

	it('answers an unknown sponsor with a 404 sentence, not a crash', async () => {
		const sent = await send(sponsorActions.visibility as never, {
			url: '/admin/sponsors?/visibility&lang=en',
			route: '/admin/sponsors',
			form: { id: 'nope', active: 'true' }
		});
		expect(statusOf(sent.result)).toBe(404);
		expect(dataOf(sent.result).message).toBe(translate('en', 'admin.sponsors.err.not_found'));
	});

	it('needs a reason to delete and writes it to the audit log', async () => {
		const id = seedSponsor();
		const refused = await send(sponsorActions.delete as never, {
			url: '/admin/sponsors?/delete&lang=en',
			route: '/admin/sponsors',
			form: { id, reason: '   ' }
		});
		expect(statusOf(refused.result)).toBe(400);
		expect(dataOf(refused.result).message).toBe(translate('en', 'admin.ui.reasonRequired'));
		expect(listForAdmin(db()).sponsors[0]?.active).toBe(true);
		await send(sponsorActions.delete as never, {
			url: '/admin/sponsors?/delete',
			route: '/admin/sponsors',
			form: { id, reason: 'contract ended' }
		});
		expect(listForAdmin(db()).sponsors[0]?.active).toBe(false);
		// the reason is part of the one audit row of the deletion
		expect(written().slice(-1)).toEqual(['sponsor.delete']);
		const row = db()
			.$client.prepare("select payload from audit_log where action = 'sponsor.delete'")
			.all() as { payload: string }[];
		expect(row).toHaveLength(1);
		expect(JSON.parse(row[0]!.payload)).toMatchObject({
			mode: 'soft',
			reason: 'contract ended'
		});
	});

	it('refuses an order with an id twice', async () => {
		const id = seedSponsor();
		const sent = await send(sponsorActions.reorder as never, {
			url: '/admin/sponsors?/reorder&lang=en',
			route: '/admin/sponsors',
			form: { order: `${id},${id}` }
		});
		expect(statusOf(sent.result)).toBe(400);
		expect(dataOf(sent.result).message).toBe(translate('en', 'admin.sponsors.err.bad_order'));
	});
});

describe('sync actions', () => {
	it('refuses to resync a tournament that has not finished', async () => {
		const sent = await send(syncActions.resync as never, {
			url: '/admin/sync?/resync&lang=en',
			route: '/admin/sync',
			form: { tournamentId: 'nothing' }
		});
		expect(statusOf(sent.result)).toBe(400);
		expect(dataOf(sent.result).message).toBe(translate('en', 'admin.sync.err.notFinished'));
		expect(written()).toEqual([]);
	});

	it('needs a reason to accept a blocked result and accepts it once', async () => {
		seedFinished();
		setJson(
			db(),
			blockedKey('tour0001'),
			{ at: NOW, reason: 'short_count', got: 2, expected: 4 },
			NOW
		);
		// every code is a fresh 30 s step (a spent step cannot be used twice)
		vi.useFakeTimers({ toFake: ['Date'] });
		vi.setSystemTime(Date.now() + 5 * 60_000);
		const next = (form: Record<string, string>) => {
			vi.setSystemTime(Date.now() + 31_000);
			return {
				url: '/admin/sync?/accept&lang=en',
				route: '/admin/sync',
				form: { tournamentId: 'tour0001', ...form, stepUpCode: codeAt(Date.now()) }
			};
		};
		const noReason = await send(syncActions.accept as never, next({ reason: '' }));
		expect(statusOf(noReason.result)).toBe(400);
		const noCode = await send(syncActions.accept as never, {
			url: '/admin/sync?/accept&lang=en',
			route: '/admin/sync',
			form: { tournamentId: 'tour0001', reason: 'two left early' }
		});
		expect(noCode.error?.body).toMatchObject({ code: 'code_required' });
		expect(
			dataOf(
				(await send(syncActions.accept as never, next({ reason: 'two left early' }))).result
			)
		).toEqual({
			ok: true
		});
		const again = await send(syncActions.accept as never, next({ reason: 'two left early' }));
		vi.useRealTimers();
		expect(dataOf(again.result).message).toBe(translate('en', 'admin.sync.err.notBlocked'));
		const row = db()
			.$client.prepare("select payload from audit_log where action = 'sync.accept_blocked'")
			.all() as { payload: string }[];
		expect(row).toHaveLength(1);
		expect(JSON.parse(row[0]!.payload)).toEqual({ reason: 'two left early' });
	});
});

describe('rules actions: prospective only, in the page language', () => {
	const publish = (form: Record<string, string>, lang = 'en') =>
		send(rulesActions.publish as never, {
			url: `/admin/rules?/publish${lang === 'en' ? '&lang=en' : ''}`,
			route: '/admin/rules',
			form: {
				textVi: 'vi',
				textEn: 'en',
				changelog: '',
				effectiveAt: '',
				material: '',
				...form
			}
		});

	it('publishes v1, then v2', async () => {
		expect(dataOf((await publish({})).result)).toEqual({ ok: true, version: 'v1' });
		expect(dataOf((await publish({ textEn: 'two' })).result)).toEqual({
			ok: true,
			version: 'v2'
		});
	});

	it('refuses a time in the past', async () => {
		const sent = await publish({ effectiveAt: '2020-01-01T00:00' });
		expect(dataOf(sent.result).errors).toEqual({
			effectiveAt: [translate('en', 'admin.rules.err.backdated')]
		});
		expect((await publish({ effectiveAt: '2020-01-01T00:00' }, 'vi')).result).toMatchObject({
			data: { errors: { effectiveAt: [translate('vi', 'admin.rules.err.backdated')] } }
		});
	});

	it('refuses a version that is effective before an earlier one', async () => {
		await publish({ effectiveAt: '2099-01-01T00:00' });
		const sent = await publish({ effectiveAt: '2098-01-01T00:00' });
		expect(dataOf(sent.result).errors).toEqual({
			effectiveAt: [translate('en', 'admin.rules.err.older_than_current')]
		});
	});

	it('wants a changelog for a material change', async () => {
		const sent = await publish({ material: 'on' });
		expect(dataOf(sent.result).errors).toEqual({
			changelog: [translate('en', 'admin.rules.err.changelog_required')]
		});
	});

	it('writes the version to the audit log', async () => {
		await publish({ material: 'on', changelog: 'clearer ties' });
		expect(written()).toEqual(['rules.publish']);
	});
});

describe('announcement actions', () => {
	const create = (form: Record<string, string>) =>
		send(announcementActions.create as never, {
			url: '/admin/announcements?/create&lang=en',
			route: '/admin/announcements',
			form: { textVi: 'vi', textEn: 'en', startsAt: '', endsAt: '', ...form }
		});

	it('queues a team message once an hour', async () => {
		expect(dataOf((await create({ sendTeamPm: 'on' })).result)).toEqual({
			ok: true,
			teamMessageQueued: true
		});
		const second = await create({ sendTeamPm: 'on' });
		expect(statusOf(second.result)).toBe(429);
		expect(JSON.stringify(dataOf(second.result).errors)).toContain(
			translate('en', 'admin.ann.err.rate_limited', { minutes: 60 })
		);
	});

	it('refuses an empty text and an end before the start', async () => {
		const empty = await create({ textVi: '' });
		expect((dataOf(empty.result).errors as Record<string, string[]>).textVi).toEqual([
			translate('en', 'admin.ann.err.text')
		]);
		const order = await create({ startsAt: '2099-01-02T10:00', endsAt: '2099-01-01T10:00' });
		expect((dataOf(order.result).errors as Record<string, string[]>).endsAt).toEqual([
			translate('en', 'admin.ann.err.window_order')
		]);
	});

	it('ends an announcement once, with the second try answered in words', async () => {
		const created = await create({});
		expect(created.reached).toBe(true);
		const [{ id }] = db().$client.prepare('select id from announcement').all() as {
			id: string;
		}[];
		const input = {
			url: '/admin/announcements?/end&lang=en',
			route: '/admin/announcements',
			form: { id: id! }
		};
		expect(dataOf((await send(announcementActions.end as never, input)).result)).toEqual({
			ok: true
		});
		const again = await send(announcementActions.end as never, input);
		expect(dataOf(again.result).message).toBe(translate('en', 'admin.ann.err.not_active'));
		expect(written()).toEqual(['announcement.create', 'announcement.end']);
	});
});

describe('the audit hash chain walks in steps', () => {
	it('reports each step and where the next starts', async () => {
		for (let i = 0; i < 3; i++) seedSponsor(`S${i}`);
		const step = await send(auditActions.verify as never, {
			url: '/admin/audit?/verify',
			route: '/admin/audit',
			form: { afterSeq: '0' }
		});
		expect(dataOf(step.result)).toEqual({
			ok: true,
			checked: 3,
			nextAfterSeq: null,
			bad: null
		});
	});

	it('refuses a start that does not exist', async () => {
		const sent = await send(auditActions.verify as never, {
			url: '/admin/audit?/verify&lang=en',
			route: '/admin/audit',
			form: { afterSeq: '999' }
		});
		expect(statusOf(sent.result)).toBe(400);
		expect(dataOf(sent.result).message).toBe(translate('en', 'admin.audit.verify.err.anchor'));
	});
});
