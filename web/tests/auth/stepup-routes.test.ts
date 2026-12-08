import { existsSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { handle } from '../../src/hooks.server.ts';
import { adminGate } from '../../src/lib/server/auth/admin-gate.ts';
import { ADMIN_ROUTES, STEP_UP_ROUTES } from '../../src/lib/server/auth/admin-routes.ts';
import { stepUpLimits } from '../../src/lib/server/auth/stepup/limits.ts';
import { closeDb, db } from '../../src/lib/server/db/index.ts';
import { migrateDb } from '../../src/lib/server/db/migrate.ts';
import { actions as enrolActions } from '../../src/routes/admin/enrol/+page.server.ts';
import { actions as verifyActions } from '../../src/routes/admin/verify/+page.server.ts';
import { ORIGIN, makeEvent, stubAuthEnv } from './harness.ts';
import { T0, adminSession, enrolAdmin } from './stepup-fixture.ts';

const SRC = path.resolve('src');
const ADMIN_ROOT = path.join(SRC, 'routes', 'admin');
const ROUTE_FILES = /^\+(page\.svelte|page\.ts|page\.server\.ts|server\.ts)$/;
const GLOBBED = /^\+(page\.server|page|layout\.server|server)\.(ts|svelte)$/;

const walk = (dir: string): string[] =>
	existsSync(dir)
		? readdirSync(dir, { recursive: true, withFileTypes: true })
				.filter((entry) => entry.isFile())
				.map((entry) => path.join(entry.parentPath, entry.name))
		: [];

/** The route id SvelteKit gives each directory under `src/routes/admin` that holds a page or endpoint. */
function adminRouteIds(): string[] {
	const dirs = new Set(
		walk(ADMIN_ROOT)
			.filter((file) => ROUTE_FILES.test(path.basename(file)))
			.map((file) => path.dirname(file))
	);
	return [...dirs]
		.map((dir) => {
			const segments = path
				.relative(path.join(SRC, 'routes'), dir)
				.split(path.sep)
				.filter((segment) => !/^\(.*\)$/.test(segment));
			return `/${segments.join('/')}`;
		})
		.sort();
}

/** A concrete URL that SvelteKit would route to this id. */
const urlFor = (id: string): string =>
	id
		.replace(/\/\[\[[^\]]+\]\]/g, '')
		.replace(/\[\.\.\.[^\]]+\]/g, 'x')
		.replace(/\[[^\]]+\]/g, 'x');

const KIND_HELP = `'evidence' when a GET can show finalist evidence or other personal data behind a prize decision (it then needs a fresh step-up even to read); 'open' for a console page that shows none`;

const user = {
	lichessId: 'boss',
	username: 'boss',
	title: null,
	roles: ['player', 'admin'] as const,
	permissions: ['admin:access'] as const
};
const session = {
	id: 'x',
	userId: 'boss',
	createdAt: T0,
	expiresAt: T0 + 8 * 3_600_000,
	adminVerifiedUntil: null
};
const GATE_USER = {
	user: { ...user, roles: [...user.roles], permissions: [...user.permissions] },
	session
};
const NAVIGATE = { get: (name: string) => (name === 'sec-fetch-mode' ? 'navigate' : null) };
const FETCH: { get: (name: string) => string | null } = { get: () => null };

describe('the admin route inventory (src/routes/admin)', () => {
	const ids = adminRouteIds();

	it('exists and holds the step-up pages at least', () => {
		expect(existsSync(ADMIN_ROOT), 'src/routes/admin is missing').toBe(true);
		const files = walk(ADMIN_ROOT).filter((file) => GLOBBED.test(path.basename(file)));
		expect(files.length).toBeGreaterThanOrEqual(2);
		expect(ids).toEqual(expect.arrayContaining(['/admin/enrol', '/admin/verify']));
	});

	it('classifies every route in ADMIN_ROUTES (add the line this message names)', () => {
		const missing = ids.filter((id) => !Object.hasOwn(ADMIN_ROUTES, id));
		const lines = missing.map((id) => `\t'${id}': 'open' | 'evidence',`).join('\n');
		expect(
			missing,
			`${missing.length} admin route(s) have no entry in ADMIN_ROUTES. Add one line each to src/lib/server/auth/admin-routes.ts (keep them sorted):\n${lines}\nUse ${KIND_HELP}. Until then the route is treated as 'evidence'.`
		).toEqual([]);
	});

	it('only knows kinds the gate understands', () => {
		for (const [id, kind] of Object.entries(ADMIN_ROUTES)) {
			expect(['open', 'evidence'], id).toContain(kind);
			expect(id.startsWith('/admin'), id).toBe(true);
		}
		expect([...STEP_UP_ROUTES].sort()).toEqual(['/admin/enrol', '/admin/verify']);
		for (const id of STEP_UP_ROUTES) expect(ADMIN_ROUTES[id]).toBe('open');
	});

	it('classifies a GET by the manifest: open reads freely, evidence needs a step-up', () => {
		for (const id of ids) {
			const kind = Object.hasOwn(ADMIN_ROUTES, id) ? ADMIN_ROUTES[id] : 'evidence';
			const gate = (headers: { get: (name: string) => string | null }) =>
				adminGate(
					{ method: 'GET', pathname: urlFor(id), headers, routeId: id },
					GATE_USER,
					T0
				);
			if (kind === 'open') {
				expect(gate(FETCH), id).toBeNull();
			} else {
				expect(gate(FETCH)?.status, `${id} (fetch)`).toBe(403);
				expect(gate(NAVIGATE)?.status, `${id} (navigation)`).toBe(303);
			}
		}
	});
});

describe('every admin route through the real hook', () => {
	beforeEach(() => {
		stubAuthEnv({ DATABASE_PATH: ':memory:' });
		closeDb();
		migrateDb(db());
		enrolAdmin(db());
	});
	afterEach(() => {
		closeDb();
		vi.unstubAllEnvs();
		for (const limiter of Object.values(stepUpLimits)) limiter.reset();
	});

	async function visit(id: string, method: string, headers: Record<string, string> = {}) {
		const { token } = adminSession(db(), 'boss', Date.now());
		const made = makeEvent({
			url: `${ORIGIN}${urlFor(id)}`,
			route: id,
			method,
			headers: {
				cookie: `__Host-session=${token}`,
				...(method === 'GET' ? {} : { origin: ORIGIN, 'sec-fetch-site': 'same-origin' }),
				...headers
			},
			form: method === 'GET' ? undefined : {}
		});
		let reached = false;
		const response = await handle({
			event: made.event,
			resolve: (async () => {
				reached = true;
				return new Response('ok');
			}) as Parameters<typeof handle>[0]['resolve']
		});
		return { reached, status: response.status };
	}

	// the ids the real files give, plus an unclassified one and a path that matched nothing
	const ids = [...adminRouteIds(), '/admin/not/yet/classified/[id]'];

	it.each(ids)('%s: GET follows its classification, without a step-up', async (id) => {
		const kind = Object.hasOwn(ADMIN_ROUTES, id) ? ADMIN_ROUTES[id] : 'evidence';
		const fetched = await visit(id, 'GET');
		if (kind === 'open') {
			expect(fetched).toEqual({ reached: true, status: 200 });
			return;
		}
		expect(fetched).toEqual({ reached: false, status: 403 });
		const navigated = await visit(id, 'GET', { 'sec-fetch-mode': 'navigate' });
		expect(navigated).toEqual({ reached: false, status: 303 });
	});

	it.each(ids)(
		'%s: every mutation needs a step-up (but the two pages that earn one)',
		async (id) => {
			for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
				const result = await visit(id, method);
				if (method === 'POST' && STEP_UP_ROUTES.has(id)) {
					expect(result.reached, `${method} ${id}`).toBe(true);
				} else {
					expect(result, `${method} ${id}`).toEqual({ reached: false, status: 403 });
				}
			}
		}
	);

	it('refuses an /admin path that matched no route, whatever its spelling', async () => {
		for (const path of [
			'/admin/nothing',
			'/%61dmin/nothing',
			'/en/admin/nothing',
			'//admin/nothing'
		]) {
			const made = makeEvent({ url: `${ORIGIN}${path}`, route: undefined });
			// no route matched: SvelteKit says so with a null id
			(made.event as { route: { id: string | null } }).route = { id: null };
			const { token } = adminSession(db(), 'boss', Date.now());
			made.event.request.headers.set('cookie', `__Host-session=${token}`);
			let reached = false;
			const response = await handle({
				event: made.event,
				resolve: (async () => {
					reached = true;
					return new Response('ok');
				}) as Parameters<typeof handle>[0]['resolve']
			});
			expect(reached, path).toBe(false);
			expect(response.status, path).toBe(403);
		}
	});
});

describe('what must never exist in the admin console', () => {
	it('has no remote functions anywhere under src/', () => {
		const remote = walk(SRC).filter((file) => /\.remote\.(ts|js)$/.test(file));
		expect(remote.map((file) => path.relative(SRC, file))).toEqual([]);
	});

	it('has no /api/admin route (every admin route lives under /admin/**)', () => {
		const candidates = [
			path.join(SRC, 'routes', 'api', 'admin'),
			path.join(SRC, 'routes', '[[lang=lang]]', 'api', 'admin')
		];
		for (const dir of candidates) {
			expect(existsSync(dir) && statSync(dir).isDirectory(), dir).toBe(false);
		}
		const odd = walk(path.join(SRC, 'routes'))
			.map((file) => path.relative(path.join(SRC, 'routes'), file))
			.filter((file) => /(^|\/)api\/admin(\/|$)/.test(file));
		expect(odd).toEqual([]);
	});

	it('keeps /admin/verify and /admin/enrol to one page, one load and their own actions', () => {
		for (const name of ['verify', 'enrol']) {
			const files = readdirSync(path.join(ADMIN_ROOT, name)).sort();
			expect(files, `no endpoint or extra module under /admin/${name}`).toEqual([
				'+page.server.ts',
				'+page.svelte'
			]);
		}
		expect(Object.keys(verifyActions)).toEqual(['default']);
		expect(Object.keys(enrolActions).sort()).toEqual(['begin', 'complete']);
	});
});
