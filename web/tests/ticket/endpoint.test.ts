import { createPublicKey, verify } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { handle } from '../../src/hooks.server.ts';
import type { AuthUser } from '../../src/lib/server/auth/roles.ts';
import { createSession } from '../../src/lib/server/auth/sessions.ts';
import { closeDb, db } from '../../src/lib/server/db/index.ts';
import { migrateDb } from '../../src/lib/server/db/migrate.ts';
import { identity, user as userTable } from '../../src/lib/server/db/schema.ts';
import { logger } from '../../src/lib/server/http/logger.ts';
import { acceptRules, publishRulesVersion } from '../../src/lib/server/participation/rules.ts';
import { deviceHash } from '../../src/lib/server/ticket/device.ts';
import { ticketLimits } from '../../src/lib/server/ticket/grant.ts';
import { pae } from '../../src/lib/server/ticket/paseto.ts';
import {
	acceptRulesAction,
	loadRulesAcceptance,
	rulesAcceptLimits
} from '../../src/lib/features/play/rules.server.ts';
import { POST } from '../../src/routes/api/play/ticket/+server.ts';
import { ORIGIN, makeEvent, stubAuthEnv } from '../auth/harness.ts';
import {
	DAY,
	NOW,
	SEASON_ID,
	addParticipant,
	addRules,
	addSeason,
	addUser,
	auditActions
} from '../participation/helpers.ts';
import { writeTicketKeys, type TicketKeyFiles } from './fixture.ts';

const TICKET_URL = `${ORIGIN}/api/play/ticket`;
const DEVICE_COOKIE = '__Host-dev_id';
type Handler = Parameters<typeof handle>[0]['resolve'];

let keys: TicketKeyFiles;

/** A signed-up player with a session; `verified: false` leaves the email unproven. */
function login(id: number, over: Parameters<typeof addUser>[2] & { verified?: boolean } = {}) {
	const { verified = true, ...seed } = over;
	addUser(db(), id, seed);
	db()
		.insert(identity)
		.values({
			provider: 'password',
			subject: `p${id}@example.org`,
			userId: id,
			email: `p${id}@example.org`,
			emailVerifiedAt: verified ? NOW - DAY : null,
			createdAt: NOW - DAY
		})
		.run();
	return createSession(db(), { userId: id, admin: false, userAgent: null, now: NOW }).token;
}

/** `POST /api/play/ticket` behind the real `handle` hook (Origin, session, cache rules). */
async function post(init: { token?: string; device?: string; origin?: string | null } = {}) {
	const cookies = [
		...(init.token ? [`__Host-session=${init.token}`] : []),
		...(init.device ? [`${DEVICE_COOKIE}=${init.device}`] : [])
	];
	const origin = init.origin === undefined ? ORIGIN : init.origin;
	const headers: Record<string, string> = {
		'sec-fetch-site': origin === ORIGIN ? 'same-origin' : 'cross-site',
		'sec-fetch-mode': 'cors',
		...(origin === null ? {} : { origin }),
		...(cookies.length ? { cookie: cookies.join('; ') } : {})
	};
	const made = makeEvent({ url: TICKET_URL, method: 'POST', headers, route: '/api/play/ticket' });
	const response = await handle({
		event: made.event,
		resolve: (async () => POST(made.event as never)) as Handler
	});
	return { response, set: made.set, body: () => response.clone().json() };
}

/** Verifies the ticket with the test key and returns its claims. */
function claimsOf(ticket: string): Record<string, unknown> {
	const [, , body, footer] = ticket.split('.');
	const raw = Buffer.from(body!, 'base64url');
	const message = raw.subarray(0, raw.length - 64);
	const foot = Buffer.from(footer!, 'base64url');
	const publicKey = createPublicKey(readFileSync(keys.env.ARENA_TICKET_KEY_FILE));
	const signed = pae([Buffer.from('v4.public.'), message, foot, Buffer.alloc(0)]);
	expect(verify(null, signed, publicKey, raw.subarray(raw.length - 64))).toBe(true);
	expect(JSON.parse(foot.toString())).toEqual({ kid: 'portal-test' });
	return JSON.parse(message.toString()) as Record<string, unknown>;
}

const deviceKey = () => Buffer.from(readFileSync(keys.env.DEVICE_HASH_KEY_FILE, 'utf8').trim());

beforeEach(() => {
	vi.useFakeTimers({ toFake: ['Date'] });
	vi.setSystemTime(NOW);
	keys = writeTicketKeys();
	stubAuthEnv({ DATABASE_PATH: ':memory:', ...keys.env });
	closeDb();
	migrateDb(db());
});
afterEach(() => {
	vi.useRealTimers();
	closeDb();
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
	ticketLimits.user.reset();
	rulesAcceptLimits.user.reset();
});

/** The `/play/rules` accept action behind the real hook; returns what the action returned. */
async function acceptOnPage(init: { token?: string; version: string; ticked?: boolean }) {
	const made = makeEvent({
		url: `${ORIGIN}/play/rules?/accept`,
		method: 'POST',
		headers: {
			origin: ORIGIN,
			'sec-fetch-site': 'same-origin',
			'sec-fetch-mode': 'navigate',
			...(init.token ? { cookie: `__Host-session=${init.token}` } : {})
		},
		form: {
			...(init.ticked === false ? {} : { acceptRules: 'true' }),
			rulesVersion: init.version
		},
		route: '/[[lang=lang]]/(arena)/play/rules'
	});
	let outcome: unknown;
	await handle({
		event: made.event,
		resolve: (async () => {
			outcome = await acceptRulesAction(made.event as never);
			return new Response(null, { status: 204 });
		}) as Handler
	});
	return outcome as { ok?: true; status?: number; data?: { code: string } };
}

const userRow = (id: number) =>
	db()
		.select({
			rulesVersion: userTable.rulesVersion,
			rulesAcceptedAt: userTable.rulesAcceptedAt
		})
		.from(userTable)
		.where(eq(userTable.id, id))
		.get();

describe('POST /api/play/ticket', () => {
	it('signs a 30 s ticket for the session user, never cached, and sets the device cookie once', async () => {
		const token = login(7, { name: 'Lê Minh' });
		const first = await post({ token });
		expect(first.response.status).toBe(200);
		expect(first.response.headers.get('cache-control')).toBe('no-store');
		const body = (await first.body()) as { ticket: string; exp: number };
		expect(Object.keys(body).sort()).toEqual(['exp', 'ticket']);
		expect(body.exp).toBe(NOW + 30_000);
		const claims = claimsOf(body.ticket);
		expect(claims).toMatchObject({
			sub: '7',
			name: 'Lê Minh',
			iat: new Date(NOW).toISOString(),
			exp: new Date(NOW + 30_000).toISOString(),
			aud: 'arena-ws'
		});
		expect(claims).not.toHaveProperty('rh');

		expect(first.set).toHaveLength(1);
		const [cookie] = first.set;
		expect(cookie).toMatchObject({
			name: DEVICE_COOKIE,
			options: {
				path: '/',
				httpOnly: true,
				secure: true,
				sameSite: 'lax',
				maxAge: 400 * 86_400
			}
		});
		expect(claims.dh).toBe(deviceHash(deviceKey(), cookie!.value!));
		expect(claims.dh).not.toContain(cookie!.value!);

		// the same browser keeps its device hash; every ticket has its own jti
		const second = await post({ token, device: cookie!.value });
		expect(second.set).toHaveLength(0);
		const again = claimsOf(((await second.body()) as { ticket: string }).ticket);
		expect(again.dh).toBe(claims.dh);
		expect(again.jti).not.toBe(claims.jti);
	});

	it('replaces a malformed device cookie', async () => {
		const token = login(7);
		const { set, body } = await post({ token, device: 'not-a-device-id' });
		expect(set.map((c) => c.name)).toEqual([DEVICE_COOKIE]);
		const claims = claimsOf(((await body()) as { ticket: string }).ticket);
		expect(claims.dh).toBe(deviceHash(deviceKey(), set[0]!.value!));
	});

	it('answers 401 without a session', async () => {
		const { response, body, set } = await post();
		expect(response.status).toBe(401);
		expect(response.headers.get('cache-control')).toBe('no-store');
		expect(await body()).toEqual({ error: 'unauthenticated' });
		expect(set).toEqual([]);
	});

	it('refuses a cross-site or Origin-less request (CSRF)', async () => {
		const token = login(7);
		for (const origin of ['https://evil.example', null]) {
			const { response, set } = await post({ token, origin });
			expect(response.status).toBe(403);
			expect(response.headers.get('cache-control')).toBe('no-store');
			expect(set).toEqual([]);
		}
		// and the route checks it again on its own
		const user: AuthUser = {
			id: 7,
			displayName: 'P7',
			emailVerified: true,
			roles: ['player'],
			permissions: ['season:join']
		};
		const made = makeEvent({ url: TICKET_URL, method: 'POST', locals: { user } });
		const direct = (await POST(made.event as never)) as Response;
		expect(direct.status).toBe(403);
		expect(await direct.json()).toEqual({ error: 'forbidden' });
	});

	it('allows six tickets a minute per user, then 429 with Retry-After', async () => {
		const alice = login(7);
		const bob = login(8);
		for (let i = 0; i < 6; i++)
			expect((await post({ token: alice })).response.status).toBe(200);
		const limited = await post({ token: alice });
		expect(limited.response.status).toBe(429);
		expect(limited.response.headers.get('retry-after')).toBe('10');
		expect((await post({ token: bob })).response.status).toBe(200);
		vi.setSystemTime(NOW + 10_000);
		expect((await post({ token: alice })).response.status).toBe(200);
	});

	it.each([
		['an unproven email', { verified: false, rulesVersion: 'v2' }, 'email_unverified'],
		['rules changed materially since sign-up', { rulesVersion: 'v1' }, 'rules_not_accepted'],
		['a name arena would refuse', { name: 'two  spaces', rulesVersion: 'v2' }, 'name_invalid']
	] as const)('refuses %s with a stable code', async (_what, over, code) => {
		addRules(db(), 'v1');
		addRules(db(), 'v2', { material: true, effectiveAt: NOW - DAY, changelog: 'new' });
		const token = login(7, over);
		const { response, body, set } = await post({ token });
		expect(response.status).toBe(403);
		expect(response.headers.get('cache-control')).toBe('no-store');
		expect(await body()).toEqual({ error: code });
		expect(set).toEqual([]);
	});

	it('plays on after a change that is not material', async () => {
		addRules(db(), 'v1');
		addRules(db(), 'v2', { effectiveAt: NOW - DAY });
		const token = login(7, { rulesVersion: 'v1' });
		expect((await post({ token })).response.status).toBe(200);
	});

	it('refuses an account that never accepted the rules in force, even unchanged ones', async () => {
		addRules(db(), 'v1');
		const token = login(7);
		const { response, body } = await post({ token });
		expect(response.status).toBe(403);
		expect(await body()).toEqual({ error: 'rules_not_accepted' });
	});

	it('refuses a minor until the guardian confirms (D-48)', async () => {
		const token = login(7);
		db().update(userTable).set({ birthDate: '2009-01-01' }).where(eq(userTable.id, 7)).run();
		const refused = await post({ token });
		expect(refused.response.status).toBe(403);
		expect(await refused.body()).toEqual({ error: 'guardian_pending' });
		db()
			.update(userTable)
			.set({ guardianConsentAt: NOW - DAY, guardianConsentVersion: 'g1' })
			.where(eq(userTable.id, 7))
			.run();
		expect((await post({ token })).response.status).toBe(200);
	});

	it('unblocks once the player accepts a new material version on /play/rules', async () => {
		addRules(db(), 'v1');
		const token = login(7, { rulesVersion: 'v1' });
		expect((await post({ token })).response.status).toBe(200);
		const published = publishRulesVersion(
			db(),
			{
				textVi: 'Luật mới',
				textEn: 'New rules',
				changelog: 'fair play',
				effectiveAt: NOW,
				material: true
			},
			'admin:1',
			NOW
		);
		expect(published).toEqual({ ok: true, version: 'v2' });
		const refused = await post({ token });
		expect(refused.response.status).toBe(403);
		expect(await refused.body()).toEqual({ error: 'rules_not_accepted' });

		expect(await acceptOnPage({ token, version: 'v2' })).toEqual({ ok: true });
		expect(userRow(7)).toEqual({ rulesVersion: 'v2', rulesAcceptedAt: NOW });
		expect(auditActions(db()).filter((a) => a === 'rules.accept')).toHaveLength(1);
		expect((await post({ token })).response.status).toBe(200);
		// a repeat changes nothing and audits nothing
		expect(await acceptOnPage({ token, version: 'v2' })).toEqual({ ok: true });
		expect(auditActions(db()).filter((a) => a === 'rules.accept')).toHaveLength(1);
	});

	it('unblocks after a season re-accept too', async () => {
		addRules(db(), 'v1');
		addSeason(db());
		const token = login(7, { rulesVersion: 'v1' });
		addParticipant(db(), 7);
		addRules(db(), 'v2', { material: true, effectiveAt: NOW - DAY, changelog: 'new' });
		expect((await post({ token })).response.status).toBe(403);
		expect(acceptRules(db(), { seasonId: SEASON_ID, userId: 7, version: 'v2' }, NOW)).toEqual({
			ok: true,
			changed: true
		});
		expect(userRow(7)?.rulesVersion).toBe('v2');
		expect((await post({ token })).response.status).toBe(200);
	});

	it('refuses an account disabled after its session was resolved', async () => {
		login(7);
		db().$client.prepare('UPDATE user SET disabled = 1 WHERE id = 7').run();
		const user: AuthUser = {
			id: 7,
			displayName: 'P7',
			emailVerified: true,
			roles: ['player'],
			permissions: ['season:join']
		};
		const made = makeEvent({
			url: TICKET_URL,
			method: 'POST',
			headers: { origin: ORIGIN, 'sec-fetch-site': 'same-origin' },
			locals: { user }
		});
		const response = (await POST(made.event as never)) as Response;
		expect(response.status).toBe(403);
		expect(await response.json()).toEqual({ error: 'account_disabled' });
	});

	it('answers 503 without leaking the configuration when the keys are missing', async () => {
		const token = login(7);
		vi.stubEnv('ARENA_TICKET_KEY_FILE', '/nonexistent/ticket.pem');
		const errors = vi.spyOn(logger, 'error').mockImplementation(() => undefined);
		const { response, body } = await post({ token });
		expect(response.status).toBe(503);
		expect(await body()).toEqual({ error: 'unavailable' });
		expect(JSON.stringify(errors.mock.calls)).not.toContain('/nonexistent');
		expect(JSON.stringify(errors.mock.calls)).toContain('ARENA_TICKET_KEY_FILE');
	});
});

describe('/play/rules', () => {
	it('shows the rules in force in the page language and a safe way back', () => {
		addRules(db(), 'v1', { textVi: '## Điều 1', textEn: '## Article 1' });
		const page = (lang: string | undefined, query: string) =>
			loadRulesAcceptance(
				{ params: { lang }, url: new URL(`${ORIGIN}/play/rules${query}`) } as never,
				NOW
			);
		const vi = page(undefined, '?returnTo=%2Fgame%2Fabcd1234');
		expect(vi.rules).toMatchObject({ version: 'v1', effectiveAt: NOW - 30 * DAY });
		expect(JSON.stringify(vi.rules?.blocks)).toContain('Điều 1');
		expect(vi.returnTo).toBe('/game/abcd1234');
		expect(JSON.stringify(page('en', '').rules?.blocks)).toContain('Article 1');
		expect(page('en', '').returnTo).toBeNull();
		expect(page(undefined, '?returnTo=%2F%2Fevil.example').returnTo).toBe('/');
	});

	it('shows nothing to accept before any rules are published', () => {
		const page = loadRulesAcceptance(
			{ params: {}, url: new URL(`${ORIGIN}/play/rules`) } as never,
			NOW
		);
		expect(page.rules).toBeNull();
	});

	it('refuses a signed-out visitor, an unticked box, a stale version and a flood', async () => {
		addRules(db(), 'v1');
		const token = login(7);
		expect(await acceptOnPage({ version: 'v1' })).toMatchObject({
			status: 401,
			data: { code: 'unauthenticated' }
		});
		expect(await acceptOnPage({ token, version: 'v1', ticked: false })).toMatchObject({
			status: 400,
			data: { code: 'invalid_input' }
		});
		expect(await acceptOnPage({ token, version: 'v0' })).toMatchObject({
			status: 409,
			data: { code: 'not_current' }
		});
		expect(userRow(7)?.rulesVersion).toBeNull();
		for (let i = 0; i < 4; i++) await acceptOnPage({ token, version: 'v1' });
		expect(await acceptOnPage({ token, version: 'v1' })).toMatchObject({
			status: 429,
			data: { code: 'rate_limited' }
		});
	});
});
