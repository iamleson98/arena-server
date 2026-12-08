import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { handle } from '../../src/hooks.server.ts';
import {
	accept,
	accountLimits,
	appeal as appealAction,
	join,
	leave,
	recheck,
	withdraw
} from '../../src/lib/features/account/actions.server.ts';
import type { EligibilityItem, ParticipationView } from '../../src/lib/features/account/types.ts';
import { authLimits } from '../../src/lib/server/auth/rate-limit.ts';
import { createSession } from '../../src/lib/server/auth/sessions.ts';
import { closeDb, db } from '../../src/lib/server/db/index.ts';
import { migrateDb } from '../../src/lib/server/db/migrate.ts';
import {
	appeal,
	auditLog,
	season,
	seasonParticipant,
	syncState,
	user
} from '../../src/lib/server/db/schema.ts';
import { logger } from '../../src/lib/server/http/logger.ts';
import { createInvite } from '../../src/lib/server/seasons/index.ts';
import { GET as participation } from '../../src/routes/api/me/participation/+server.ts';
import { ORIGIN, makeEvent, stubAuthEnv, type EventInit } from '../auth/harness.ts';
import {
	DAY,
	NOW,
	SEASON_ID,
	addParticipant,
	addRules,
	addSeason,
	addTeamMember,
	addUser
} from '../participation/helpers.ts';

type Handler = (event: never) => unknown;

type Body = Partial<ParticipationView> & {
	eligibility: EligibilityItem[];
	code?: string;
	errors: Record<string, string[]>;
	reasons?: string[];
	ok?: boolean;
	status?: string;
};

/** Runs a route handler or action behind the real `handle` hook (Origin, session, cache rules). */
async function visit(
	init: EventInit & { token?: string; origin?: string },
	run: Handler,
	routeId = '/x'
) {
	const method = init.method ?? 'GET';
	const headers: Record<string, string> = {
		'sec-fetch-site': 'same-origin',
		'sec-fetch-mode': method === 'GET' ? 'navigate' : 'cors',
		...(method === 'GET' ? {} : { origin: init.origin ?? ORIGIN }),
		...(init.token ? { cookie: `__Host-session=${init.token}` } : {}),
		...init.headers
	};
	if (init.origin && init.origin !== ORIGIN) headers['sec-fetch-site'] = 'cross-site';
	const made = makeEvent({ ...init, method, headers, route: routeId });
	let outcome: unknown;
	const response = await handle({
		event: made.event,
		resolve: (async () => {
			outcome = await run(made.event as never);
			if (outcome instanceof Response) return outcome;
			const raw = (outcome as { status?: unknown } | null)?.status;
			const failed = typeof raw === 'number';
			const status = failed ? raw : 200;
			return Response.json(failed ? (outcome as { data: unknown }).data : outcome, {
				status
			});
		}) as Parameters<typeof handle>[0]['resolve']
	});
	return {
		response,
		outcome,
		body: () => response.clone().json() as Promise<Body>
	};
}

const login = (id: string): string => {
	addUser(db(), id);
	return createSession(db(), { userId: id, admin: false, userAgent: null, now: NOW }).token;
};

const form = (fields: Record<string, string>): EventInit => ({
	url: `${ORIGIN}/join`,
	method: 'POST',
	form: fields
});
const joinForm = (extra: Record<string, string> = {}) =>
	form({ acceptRules: 'true', rulesVersion: 'v1', inviteCode: '', ...extra });

beforeEach(() => {
	vi.useFakeTimers({ toFake: ['Date'] });
	vi.setSystemTime(NOW);
	stubAuthEnv({ DATABASE_PATH: ':memory:' });
	closeDb();
	migrateDb(db());
	addSeason(db());
	addRules(db(), 'v1');
});
afterEach(() => {
	vi.useRealTimers();
	closeDb();
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
	for (const limiter of [...Object.values(authLimits), ...Object.values(accountLimits)]) {
		limiter.reset();
	}
});

describe('GET /api/me/participation', () => {
	it('answers 401 without a session, never cached', async () => {
		const { response, body } = await visit(
			{ url: `${ORIGIN}/api/me/participation` },
			participation as Handler
		);
		expect(response.status).toBe(401);
		expect(response.headers.get('cache-control')).toMatch(/no-store/);
		expect(await body()).toEqual({ authenticated: false });
	});

	it('returns the season, the checklist and the next step for a signed-in player', async () => {
		const token = login('alice');
		const { response, body } = await visit(
			{ url: `${ORIGIN}/api/me/participation`, token },
			participation as Handler
		);
		console.log(JSON.stringify(await body()));
		expect(response.status).toBe(200);
		expect(response.headers.get('cache-control')).toMatch(/no-store/);
		const view = await body();
		expect(view).toMatchObject({
			authenticated: true,
			serverNow: NOW,
			user: { lichessId: 'alice' },
			season: { id: SEASON_ID, joinable: true, registration: 'open' },
			participation: null,
			profileFresh: true,
			rulesVersion: 'v1',
			inviteRequired: false,
			appealOpen: false
		});
		expect(
			view.eligibility.map((i: { key: string; status: string }) => [i.key, i.status])
		).toEqual([
			['accountAge', 'pass'],
			['ratedGames', 'pass'],
			['goodStanding', 'pass'],
			['rulesAccepted', 'unknown']
		]);
		expect(JSON.stringify(view)).not.toMatch(/token|password|hash/i);
	});

	it('marks every row unknown when the mirrored profile is stale and fail when a rule is not met', async () => {
		const stale = login('stale');
		db()
			.update(user)
			.set({ lastProfileSyncAt: NOW - 30 * 3_600_000 })
			.where(eq(user.lichessId, 'stale'))
			.run();
		let view = await (
			await visit(
				{ url: `${ORIGIN}/api/me/participation`, token: stale },
				participation as Handler
			)
		).body();
		expect(view.profileFresh).toBe(false);
		expect(view.eligibility.slice(0, 3).map((i: { status: string }) => i.status)).toEqual([
			'unknown',
			'unknown',
			'unknown'
		]);

		addUser(db(), 'newbie', {
			createdAtLichess: NOW - 2 * DAY,
			ratings: { blitz: 1200, ratedGames: 3 }
		});
		const token = createSession(db(), {
			userId: 'newbie',
			admin: false,
			userAgent: null,
			now: NOW
		}).token;
		view = await (
			await visit({ url: `${ORIGIN}/api/me/participation`, token }, participation as Handler)
		).body();
		expect(view.eligibility.slice(0, 3).map((i: { status: string }) => i.status)).toEqual([
			'fail',
			'fail',
			'pass'
		]);
		expect(view.eligibility[0]).toMatchObject({ need: 14, have: 2 });
		expect(view.eligibility[1]).toMatchObject({ need: 20, have: 3 });
	});

	it('reports participation, the team and a pending re-acceptance', async () => {
		const token = login('bob');
		addParticipant(db(), 'bob');
		addTeamMember(db(), 'bob');
		addRules(db(), 'v2', { material: true, effectiveAt: NOW - DAY });
		const view = await (
			await visit({ url: `${ORIGIN}/api/me/participation`, token }, participation as Handler)
		).body();
		expect(view.participation).toMatchObject({
			status: 'active',
			inTeam: true,
			needsReacceptance: true,
			nextStep: 'participation.next.accept_rules'
		});
	});

	it('offers an appeal during review to a removed player and shows the existing one', async () => {
		const token = login('carol');
		addParticipant(db(), 'carol', 'removed');
		db()
			.update(season)
			.set({ status: 'review', reviewEndsAt: NOW + 3 * DAY })
			.where(eq(season.id, SEASON_ID))
			.run();
		const url = `${ORIGIN}/api/me/participation`;
		let view = await (await visit({ url, token }, participation as Handler)).body();
		expect(view).toMatchObject({
			appealOpen: true,
			appealDeadline: NOW + 3 * DAY,
			appeal: null
		});
		const sent = await visit(
			{ ...form({ text: 'I was removed by mistake' }), url: `${ORIGIN}/appeal`, token },
			appealAction as Handler
		);
		expect(sent.response.status).toBe(200);
		view = await (await visit({ url, token }, participation as Handler)).body();
		expect(view.appealOpen).toBe(false);
		expect(view.appeal).toMatchObject({ status: 'open', text: 'I was removed by mistake' });
	});
});

describe('two seasons: one in review, the next already open', () => {
	it('keeps the appeal, its view and the withdrawal on the season under review', async () => {
		const token = login('carol');
		addParticipant(db(), 'carol', 'removed');
		db()
			.update(season)
			.set({ status: 'review', reviewEndsAt: NOW + 3 * DAY })
			.where(eq(season.id, SEASON_ID))
			.run();
		addSeason(db(), {
			id: 'season-2',
			name: 'Season 2',
			status: 'scheduled',
			startsAt: NOW + 5 * DAY,
			endsAt: NOW + 90 * DAY,
			teamId: 'team-two'
		});
		const url = `${ORIGIN}/api/me/participation`;
		let view = await (await visit({ url, token }, participation as Handler)).body();
		expect(view.season).toMatchObject({ id: 'season-2', joinable: true });
		expect(view.participation).toBeNull();
		expect(view).toMatchObject({
			appealSeason: { id: SEASON_ID },
			appealParticipant: true,
			appealOpen: true,
			appealDeadline: NOW + 3 * DAY
		});

		const sent = await visit(
			{ ...form({ text: 'removed by mistake' }), url: `${ORIGIN}/appeal`, token },
			appealAction as Handler
		);
		expect(sent.response.status).toBe(200);
		const row = db().select().from(appeal).get()!;
		expect(row.seasonId).toBe(SEASON_ID);
		view = await (await visit({ url, token }, participation as Handler)).body();
		expect(view.appeal).toMatchObject({ id: row.id, status: 'open' });

		const out = await visit(
			{ ...form({ appealId: row.id }), url: `${ORIGIN}/appeal`, token },
			withdraw as Handler
		);
		expect(out.response.status).toBe(200);
		expect(db().select().from(appeal).get()?.status).toBe('withdrawn');
	});

	it('leaves the season the player is in, not the newest one', async () => {
		const token = login('bob');
		addParticipant(db(), 'bob');
		addSeason(db(), {
			id: 'season-2',
			name: 'Season 2',
			status: 'scheduled',
			startsAt: NOW + 5 * DAY,
			endsAt: NOW + 90 * DAY,
			teamId: 'team-two'
		});
		const { response } = await visit(
			{ ...form({ confirm: 'true' }), url: `${ORIGIN}/me`, token },
			leave as Handler
		);
		expect(response.status).toBe(200);
		expect(db().select().from(seasonParticipant).get()).toMatchObject({
			seasonId: SEASON_ID,
			status: 'removed'
		});
	});
});

describe('actions', () => {
	const action = (token: string | undefined, fields: Record<string, string>, run: Handler) =>
		visit({ ...form(fields), token }, run);

	it('refuses a foreign Origin before any action runs', async () => {
		const token = login('alice');
		const { response, outcome } = await visit(
			{ ...joinForm(), token, origin: 'https://evil.example' },
			join as Handler
		);
		expect(response.status).toBe(403);
		expect(outcome).toBeUndefined();
		expect(db().select().from(seasonParticipant).all()).toHaveLength(0);
	});

	it('needs a session: 401 and no write', async () => {
		login('alice');
		const { response, body } = await action(undefined, joinForm().form!, join as Handler);
		expect(response.status).toBe(401);
		expect((await body()).code).toBe('unauthenticated');
		expect(db().select().from(seasonParticipant).all()).toHaveLength(0);
	});

	it('joins with the accepted rules version, records it and audits it', async () => {
		const token = login('alice');
		const { response, body } = await action(token, joinForm().form!, join as Handler);
		expect(response.status).toBe(200);
		expect(await body()).toMatchObject({ ok: true, status: 'active' });
		const row = db().select().from(seasonParticipant).get();
		expect(row).toMatchObject({
			userId: 'alice',
			status: 'active',
			rulesVersionAccepted: 'v1'
		});
		expect(
			db()
				.select()
				.from(auditLog)
				.all()
				.map((a) => a.action)
		).toContain('participation.join');
	});

	it('refuses a rules version that is no longer current and an unticked box', async () => {
		const token = login('alice');
		let result = await action(token, joinForm({ rulesVersion: 'v0' }).form!, join as Handler);
		expect(result.response.status).toBe(409);
		expect((await result.body()).code).toBe('not_current');
		result = await action(token, joinForm({ acceptRules: 'false' }).form!, join as Handler);
		expect(result.response.status).toBe(400);
		expect((await result.body()).errors.acceptRules).toBeDefined();
		expect(db().select().from(seasonParticipant).all()).toHaveLength(0);
	});

	it('explains an ineligible join with the reasons and writes nothing', async () => {
		addUser(db(), 'newbie', {
			createdAtLichess: NOW - DAY,
			ratings: { blitz: 1200, ratedGames: 1 }
		});
		const token = createSession(db(), {
			userId: 'newbie',
			admin: false,
			userAgent: null,
			now: NOW
		}).token;
		const { response, body } = await action(token, joinForm().form!, join as Handler);
		expect(response.status).toBe(422);
		const data = await body();
		expect(data.code).toBe('not_eligible');
		expect(data.reasons).toEqual(['account_too_young', 'too_few_rated_games']);
		expect(db().select().from(seasonParticipant).all()).toHaveLength(0);
	});

	it('rate limits join attempts per user', async () => {
		const token = login('alice');
		let last = 0;
		for (let i = 0; i < 10; i += 1) {
			last = (await action(token, joinForm({ rulesVersion: 'v0' }).form!, join as Handler))
				.response.status;
		}
		expect(last).toBe(429);
	});

	it('re-accepts a newer rules version', async () => {
		const token = login('bob');
		addParticipant(db(), 'bob');
		addRules(db(), 'v2', { material: true, effectiveAt: NOW - DAY });
		const { response } = await action(
			token,
			joinForm({ rulesVersion: 'v2' }).form!,
			accept as Handler
		);
		expect(response.status).toBe(200);
		expect(db().select().from(seasonParticipant).get()?.rulesVersionAccepted).toBe('v2');
	});

	it('leaves the season only with the confirmation', async () => {
		const token = login('bob');
		addParticipant(db(), 'bob');
		let result = await action(token, { confirm: 'false' }, leave as Handler);
		expect(result.response.status).toBe(400);
		result = await action(token, { confirm: 'true' }, leave as Handler);
		expect(result.response.status).toBe(200);
		// no sync engine in this process: the queued kick finishes it, said as a note, not an error
		expect(await result.body()).toMatchObject({ ok: true, followUp: 'queued' });
		expect(db().select().from(seasonParticipant).get()).toMatchObject({
			status: 'removed',
			reason: 'left'
		});
	});

	it('asks for a profile re-check without writing anything else', async () => {
		const token = login('alice');
		const { response } = await visit({ ...form({}), token }, recheck as Handler);
		expect(response.status).toBe(200);
		expect(
			db()
				.select()
				.from(syncState)
				.all()
				.some((r) => r.key.includes('alice'))
		).toBe(true);
	});

	it("withdraws only the player's own open appeal", async () => {
		const token = login('carol');
		login('dave');
		addParticipant(db(), 'carol', 'dq');
		db()
			.update(season)
			.set({ status: 'review', reviewEndsAt: NOW + DAY })
			.where(eq(season.id, SEASON_ID))
			.run();
		const sent = await action(token, { text: 'please review' }, appealAction as Handler);
		expect(sent.response.status).toBe(200);
		const id = db().select().from(appeal).get()!.id;
		const otherToken = createSession(db(), {
			userId: 'dave',
			admin: false,
			userAgent: null,
			now: NOW
		}).token;
		const stranger = await action(otherToken, { appealId: id }, withdraw as Handler);
		expect(stranger.response.status).toBe(422);
		expect(db().select().from(appeal).get()?.status).toBe('open');
		const own = await action(token, { appealId: id }, withdraw as Handler);
		expect(own.response.status).toBe(200);
		expect(db().select().from(appeal).get()?.status).toBe('withdrawn');
	});

	it('answers an appeal outside the review window with a typed error', async () => {
		const token = login('carol');
		addParticipant(db(), 'carol', 'dq');
		const { response, body } = await action(
			token,
			{ text: 'too early' },
			appealAction as Handler
		);
		expect(response.status).toBe(422);
		expect((await body()).code).toBe('not_in_review');
	});
});

describe('invitation codes', () => {
	const capture = () => {
		const lines: string[] = [];
		for (const level of ['trace', 'debug', 'info', 'warn', 'error', 'fatal'] as const) {
			vi.spyOn(logger, level).mockImplementation(((...args: unknown[]) => {
				lines.push(JSON.stringify(args));
			}) as never);
		}
		for (const level of ['log', 'info', 'warn', 'error'] as const) {
			vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
				lines.push(JSON.stringify(args));
			});
		}
		return lines;
	};

	it('never reaches a log or an error message, on the landing route or in the join action', async () => {
		db()
			.update(season)
			.set({ registration: 'invite_only' })
			.where(eq(season.id, SEASON_ID))
			.run();
		const invite = createInvite(db(), { seasonId: SEASON_ID }, 'admin', NOW);
		if (!invite.ok) throw new Error('invite');
		const wrong = 'WrongCode_1234567890';
		const lines = capture();
		const token = login('alice');

		await visit(
			{ url: `${ORIGIN}/join/${invite.code}` },
			(() => new Response('<html></html>')) as Handler,
			'/[[lang=lang]]/join/[code]'
		);
		const bad = await visit(
			{ ...joinForm({ inviteCode: wrong }), token },
			join as Handler,
			'/[[lang=lang]]/join'
		);
		const good = await visit(
			{ ...joinForm({ inviteCode: invite.code }), token },
			join as Handler,
			'/[[lang=lang]]/join'
		);
		expect(bad.response.status).toBe(422);
		expect(JSON.stringify(await bad.body())).not.toContain(wrong);
		expect(good.response.status).toBe(200);
		expect(await good.body()).toMatchObject({ ok: true, status: 'pending' });
		expect(lines.length).toBeGreaterThan(0);
		const everything = lines.join('\n');
		expect(everything).not.toContain(invite.code);
		expect(everything).not.toContain(wrong);
		expect(JSON.stringify(await good.body())).not.toContain(invite.code);
	});
});
