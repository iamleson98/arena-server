import { existsSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ADMIN_ROUTES, adminRouteKind } from '../../src/lib/server/auth/admin-routes.ts';
import { db } from '../../src/lib/server/db/index.ts';
import { createSponsor } from '../../src/lib/server/sponsors/index.ts';
import { load as announcementsLoad } from '../../src/routes/admin/announcements/+page.server.ts';
import { load as auditLoad } from '../../src/routes/admin/audit/+page.server.ts';
import { load as dashboardLoad } from '../../src/routes/admin/+page.server.ts';
import { load as layoutLoad } from '../../src/routes/admin/+layout.server.ts';
import { load as rulesLoad } from '../../src/routes/admin/rules/+page.server.ts';
import { load as settingsLoad } from '../../src/routes/admin/settings/+page.server.ts';
import { load as sponsorLoad } from '../../src/routes/admin/sponsors/[id]/+page.server.ts';
import { load as sponsorsLoad } from '../../src/routes/admin/sponsors/+page.server.ts';
import { load as syncLoad } from '../../src/routes/admin/sync/+page.server.ts';
import { ADMIN_KEY, ORIGIN, makeEvent } from '../auth/harness.ts';
import { ADMIN, setupAdminWorld } from './support.ts';

let world: ReturnType<typeof setupAdminWorld>;
beforeEach(() => {
	world = setupAdminWorld();
});
afterEach(() => world.cleanup());

const NOW = Date.now();
const asAdmin = (until: number | null, url = '/admin') =>
	makeEvent({
		url: `${ORIGIN}${url}`,
		route: url,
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
				adminVerifiedUntil: until
			}
		}
	}).event as never;
const run = (load: (event: never) => unknown, event: never) =>
	load(event) as never as Record<string, unknown>;

describe('the route manifest', () => {
	const ADDED = [
		'/admin',
		'/admin/announcements',
		'/admin/audit',
		'/admin/rules',
		'/admin/settings',
		'/admin/sponsors',
		'/admin/sponsors/[id]',
		'/admin/sponsors/new',
		'/admin/sync'
	];

	it('lists every route of the console shell, dashboard and these areas', () => {
		for (const id of ADDED) expect(Object.hasOwn(ADMIN_ROUTES, id), id).toBe(true);
	});

	it('has a route file for each of them and no page of mine missing from the list', () => {
		const root = path.resolve('src/routes');
		for (const id of ADDED)
			expect(existsSync(path.join(root, id, '+page.svelte')), id).toBe(true);
		const mine = ['sponsors', 'sync', 'audit', 'rules', 'announcements', 'settings'];
		const found = mine.flatMap((area) =>
			readdirSync(path.join(root, 'admin', area), { recursive: true, withFileTypes: true })
				.filter((entry) => entry.isFile() && entry.name === '+page.svelte')
				.map((entry) => `/${path.relative(root, entry.parentPath)}`)
		);
		for (const id of found) expect(ADDED, id).toContain(id);
	});

	it('reads the audit log only behind a step-up: it can hold reasons and names', () => {
		expect(adminRouteKind('/admin/audit')).toBe('evidence');
		for (const id of ADDED.filter((id) => id !== '/admin/audit'))
			expect(adminRouteKind(id), id).toBe('open');
	});

	it('has no endpoint under these areas: every change is a form action', () => {
		const root = path.resolve('src/routes/admin');
		const files = readdirSync(root, { recursive: true, withFileTypes: true })
			.filter((entry) => entry.isFile())
			.map((entry) => entry.name);
		expect(files.filter((name) => name.startsWith('+server'))).toEqual([]);
		expect(existsSync(path.resolve('src/routes/api/admin'))).toBe(false);
	});
});

describe('loads', () => {
	it('the layout names the admin, the language and the step-up, nothing more', async () => {
		const event = asAdmin(NOW + 120_000, '/admin');
		(event as { url: URL }).url = new URL(`${ORIGIN}/admin?lang=en`);
		const data = run(layoutLoad as never, event);
		expect(Object.keys(data).sort()).toEqual(['admin', 'lang', 'serverNow', 'stepUpUntil']);
		expect(data).toMatchObject({
			lang: 'en',
			stepUpUntil: NOW + 120_000,
			admin: { username: ADMIN }
		});
	});

	it('the layout falls back to Vietnamese and to no step-up', () => {
		expect(run(layoutLoad as never, asAdmin(null))).toMatchObject({
			lang: 'vi',
			stepUpUntil: null
		});
	});

	it('the dashboard shows recent audit rows without their payload', () => {
		createSponsor(db(), ADMIN, {
			name: 'Secret Co',
			tier: 'gold',
			linkUrl: 'https://secret.example.com',
			amount: 987_654_321
		});
		const data = run(dashboardLoad as never, asAdmin(null));
		const rows = data.recentAudit as Record<string, unknown>[];
		expect(rows).toHaveLength(1);
		expect(Object.keys(rows[0]!).sort()).toEqual(['action', 'actor', 'at', 'seq', 'target']);
		expect(JSON.stringify(data)).not.toContain('987654321');
		expect(data.counts).toBeDefined();
	});

	it('the audit log needs a step-up even to be read, and sends the admin to verify', () => {
		let thrown: unknown;
		try {
			auditLoad(asAdmin(null, '/admin/audit?page=2') as never);
		} catch (error) {
			thrown = error;
		}
		expect(thrown).toMatchObject({ status: 303 });
		expect((thrown as { location: string }).location).toMatch(/^\/admin\/verify\?returnTo=/);
	});

	it('the audit log pages, filters and lists the actions that exist', () => {
		createSponsor(db(), ADMIN, {
			name: 'One',
			tier: 'gold',
			linkUrl: 'https://one.example.com'
		});
		const data = run(auditLoad as never, asAdmin(NOW + 60_000, '/admin/audit'));
		expect(data).toMatchObject({
			lastSeq: 1,
			actionNames: ['sponsor.create'],
			paging: { page: 1, hasMore: false }
		});
		const filtered = asAdmin(NOW + 60_000, '/admin/audit');
		(filtered as { url: URL }).url = new URL(`${ORIGIN}/admin/audit?actor=nobody`);
		expect((run(auditLoad as never, filtered).rows as unknown[]).length).toBe(0);
	});

	it('the settings page is read only and carries no secret', async () => {
		const data = (await (settingsLoad as (event: never) => Promise<Record<string, unknown>>)(
			asAdmin(null, '/admin/settings')
		)) as Record<string, unknown>;
		const text = JSON.stringify(data);
		expect(text).not.toContain(ADMIN_KEY);
		expect(text).not.toContain('ORIGIN');
		expect(data).toMatchObject({
			environment: 'production',
			stepUpMinutes: 5,
			mediaWritable: true,
			gate: { mode: 'off', reason: 'temporary' }
		});
		expect(data.dbBytes).toBeGreaterThan(0);
		expect(Object.keys(data).sort()).toEqual([
			'dbBytes',
			'environment',
			'gate',
			'mediaWritable',
			'organizerToken',
			'serverNow',
			'stepUpMinutes',
			'syncEnabled',
			'syncMessage',
			'version'
		]);
	});

	it('the sponsors list carries money totals per currency, and a missing sponsor is a 404', () => {
		createSponsor(db(), ADMIN, {
			name: 'Usd Co',
			tier: 'gold',
			linkUrl: 'https://usd.example.com',
			amount: 5000,
			currency: 'USD'
		});
		createSponsor(db(), ADMIN, {
			name: 'Vnd Co',
			tier: 'gold',
			linkUrl: 'https://vnd.example.com',
			amount: 2_000_000
		});
		const data = run(sponsorsLoad as never, asAdmin(null, '/admin/sponsors'));
		expect((data.moneyTotals as { currency: string }[]).map((t) => t.currency).sort()).toEqual([
			'USD',
			'VND'
		]);
		const event = asAdmin(null, '/admin/sponsors/nope');
		(event as { params: Record<string, string> }).params = { id: 'nope' };
		expect(() => sponsorLoad(event as never)).toThrow(expect.objectContaining({ status: 404 }));
	});

	it('the other pages load on an empty database', async () => {
		expect(run(syncLoad as never, asAdmin(null, '/admin/sync'))).toMatchObject({ queue: [] });
		expect(run(rulesLoad as never, asAdmin(null, '/admin/rules'))).toMatchObject({
			versions: [],
			inForce: null,
			draft: { textVi: '', textEn: '' }
		});
		expect(
			run(announcementsLoad as never, asAdmin(null, '/admin/announcements'))
		).toMatchObject({
			announcements: [],
			teamConfigured: true
		});
	});

	it('every load refuses someone who is not an admin', async () => {
		const event = makeEvent({ url: `${ORIGIN}/admin`, route: '/admin' }).event as never;
		for (const load of [
			layoutLoad,
			dashboardLoad,
			syncLoad,
			rulesLoad,
			sponsorsLoad,
			announcementsLoad
		])
			expect(() => (load as (event: never) => unknown)(event)).toThrow(
				expect.objectContaining({ status: 401 })
			);
		await expect(
			(settingsLoad as (event: never) => Promise<unknown>)(event)
		).rejects.toMatchObject({ status: 401 });
	});
});
