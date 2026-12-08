import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { oauthSettings, type OAuthSettings } from '../../src/lib/server/auth/config.ts';
import { pkceChallenge, sha256Hex } from '../../src/lib/server/auth/crypto.ts';
import {
	MAX_IN_FLIGHT,
	OAUTH_STATE_TTL_MS,
	PURGE_BATCH,
	beginLogin,
	completeLogin,
	lichessPaused,
	type LoginInput
} from '../../src/lib/server/auth/oauth.ts';
import type { Db } from '../../src/lib/server/db/connection.ts';
import { oauthState, session, syncJob, syncState, user } from '../../src/lib/server/db/schema.ts';
import { Lane } from '../../src/lib/server/lichess/lane.ts';
import { profileRecheckKey } from '../../src/lib/server/sync/jobs/userProfiles.ts';
import {
	AUTH_CODE,
	ORIGIN,
	PLAYER_TOKEN,
	fakeLichess,
	json,
	memoryDb,
	seedUser,
	stubAuthEnv
} from './harness.ts';

const NOW = 1_800_000_000_000;
const ADMINS: ReadonlySet<string> = new Set(['boss']);

let db: Db;
beforeEach(() => {
	stubAuthEnv();
	db = memoryDb();
});
afterEach(() => {
	vi.unstubAllEnvs();
	Lane.current?.close();
});

/** Starts a sign-in the way `/auth/login` does and returns what the browser would hold. */
function start(returnTo: unknown = '/standings', settings: OAuthSettings = oauthSettings()) {
	const begun = beginLogin(db, settings, { returnTo, now: NOW });
	if (begun === null) throw new Error('sign-in refused');
	const params = new URL(begun.authorizeUrl).searchParams;
	return { settings, ...begun, state: params.get('state') ?? '' };
}

function input(binder: string | null, state: string, extra: Partial<LoginInput> = {}): LoginInput {
	return {
		code: AUTH_CODE,
		state,
		error: null,
		binder,
		userAgent: 'test-agent',
		now: NOW + 1000,
		...extra
	};
}

const finish = (
	started: ReturnType<typeof start>,
	lichess: ReturnType<typeof fakeLichess>,
	extra: Partial<LoginInput> = {},
	admins: ReadonlySet<string> = ADMINS
) =>
	completeLogin(
		db,
		started.settings,
		admins,
		input(started.binder, started.state, extra),
		lichess.fetch
	);

const stateRow = (state: string) =>
	db
		.select()
		.from(oauthState)
		.where(eq(oauthState.state, sha256Hex(state)))
		.get();

describe('beginLogin', () => {
	it('builds the Lichess authorize URL with PKCE S256, exact redirect_uri and no scope', () => {
		const { authorizeUrl, state, binder } = start();
		const url = new URL(authorizeUrl);
		expect(`${url.origin}${url.pathname}`).toBe('https://lichess.org/oauth');
		expect(Object.fromEntries(url.searchParams)).toEqual({
			response_type: 'code',
			client_id: 'chess-arena-test',
			redirect_uri: `${ORIGIN}/auth/callback`,
			code_challenge_method: 'S256',
			code_challenge: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/),
			state
		});
		expect(url.searchParams.has('scope')).toBe(false);
		expect(authorizeUrl).not.toContain(binder);
	});

	it('stores only a hash of the state, the sealed verifier and the safe returnTo', () => {
		const { state, binder } = start('/standings?tab=1');
		const [row] = db.select().from(oauthState).all();
		expect(row.state).toBe(sha256Hex(state));
		expect(row.redirectTo).toBe('/standings?tab=1');
		expect(row.expiresAt - row.createdAt).toBe(OAUTH_STATE_TTL_MS);
		expect(row.usedAt).toBeNull();
		const dump = JSON.stringify(row);
		expect(dump).not.toContain(state);
		expect(dump).not.toContain(binder);
		expect(row.verifier).not.toMatch(/^[A-Za-z0-9_-]{43}$/);
	});

	it.each([
		'//evil.com',
		'/\\evil',
		'https://evil.example',
		'/%2F/evil',
		'/auth/login',
		'/api/me',
		'/%61pi/me',
		'/r/12',
		'/healthz'
	])('stores the home page instead of the unsafe returnTo %s', (returnTo) => {
		start(returnTo);
		expect(db.select().from(oauthState).get()?.redirectTo).toBe('/');
	});

	it('purges expired states in bounded batches, never the whole table', () => {
		const expired = Array.from({ length: PURGE_BATCH * 2 + 100 }, (_, i) => ({
			state: `old${i}`,
			verifier: 'v',
			redirectTo: '/',
			createdAt: 1,
			expiresAt: 2
		}));
		for (let i = 0; i < expired.length; i += 500) {
			db.insert(oauthState)
				.values(expired.slice(i, i + 500))
				.run();
		}
		start();
		expect(db.select().from(oauthState).all()).toHaveLength(expired.length - PURGE_BATCH + 1);
		start();
		start();
		expect(db.select().from(oauthState).all()).toHaveLength(3);
	});

	it('finds expired rows through the expires_at index', () => {
		const plan = db.$client
			.prepare(
				'EXPLAIN QUERY PLAN SELECT state FROM oauth_state WHERE expires_at <= ? LIMIT 500'
			)
			.all(NOW) as { detail: string }[];
		expect(plan.map((row) => row.detail).join(' ')).toContain('oauth_state_expires_idx');
	});

	it('refuses to start another sign-in above the pending limit, and expired rows do not count', () => {
		const small = { ...oauthSettings(), maxPendingStates: 3 };
		for (let i = 0; i < 3; i++) start('/', small);
		expect(beginLogin(db, small, { returnTo: '/', now: NOW })).toBeNull();
		expect(db.select().from(oauthState).all()).toHaveLength(3);
		expect(
			beginLogin(db, small, { returnTo: '/', now: NOW + OAUTH_STATE_TTL_MS + 1 })
		).not.toBeNull();
	});
});

describe('completeLogin', () => {
	it('signs a player in: code exchange with the verifier, account read, token revoked, session opened', async () => {
		const started = start('/standings');
		const lichess = fakeLichess();
		const result = await finish(started, lichess);

		expect(result).toMatchObject({ ok: true, redirectTo: '/standings' });
		expect(lichess.paths()).toEqual([
			'POST /api/token',
			'GET /api/account',
			'DELETE /api/token'
		]);

		const [exchange, account, revoke] = lichess.calls;
		const form = new URLSearchParams(exchange.body);
		expect(Object.fromEntries(form)).toEqual({
			grant_type: 'authorization_code',
			code: AUTH_CODE,
			code_verifier: expect.any(String),
			redirect_uri: `${ORIGIN}/auth/callback`,
			client_id: 'chess-arena-test'
		});
		expect(pkceChallenge(form.get('code_verifier') ?? '')).toBe(
			new URL(started.authorizeUrl).searchParams.get('code_challenge')
		);
		expect(account.headers.get('authorization')).toBe(`Bearer ${PLAYER_TOKEN}`);
		expect(revoke.headers.get('authorization')).toBe(`Bearer ${PLAYER_TOKEN}`);
		for (const call of lichess.calls) {
			expect(call.init.redirect).toBe('error');
			expect(call.init.credentials).toBe('omit');
			expect(call.init.signal).toBeInstanceOf(AbortSignal);
		}
	});

	it('upserts the user by lowercase Lichess id without ever writing the flags', async () => {
		const first = start();
		await finish(
			first,
			fakeLichess({
				account: json({
					id: 'Magnus',
					username: 'Magnus',
					title: 'GM',
					createdAt: 1_500_000_000_000
				})
			})
		);
		expect(db.select().from(user).get()).toMatchObject({
			lichessId: 'magnus',
			username: 'Magnus',
			title: 'GM',
			createdAtLichess: 1_500_000_000_000,
			disabled: false,
			tosViolation: false,
			createdAt: NOW + 1000
		});

		const second = start();
		await finish(second, fakeLichess({ account: json({ id: 'magnus', username: 'MAGNUS' }) }), {
			now: NOW + 5000
		});
		const rows = db.select().from(user).all();
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({
			username: 'MAGNUS',
			title: null,
			createdAtLichess: 1_500_000_000_000
		});
		expect(db.select().from(session).all()).toHaveLength(2);
	});

	it('stores the session by hash only, with no client address', async () => {
		const result = await finish(start(), fakeLichess(), { userAgent: 'agent' });
		if (!result.ok) throw new Error('expected a session');
		const [row] = db.select().from(session).all();
		expect(row.id).toBe(sha256Hex(result.token));
		expect(JSON.stringify(row)).not.toContain(result.token);
		expect(row).toMatchObject({
			userId: 'magnus',
			ipHash: null,
			userAgent: 'agent',
			adminVerifiedUntil: null
		});
		expect(result.maxAgeSeconds).toBe(90 * 24 * 3600);
	});

	it('works exactly once per state', async () => {
		const started = start();
		const lichess = fakeLichess();
		expect((await finish(started, lichess)).ok).toBe(true);
		const calls = lichess.calls.length;
		expect(await finish(started, lichess)).toEqual({ ok: false, reason: 'state_invalid' });
		expect(lichess.calls).toHaveLength(calls);
		const row = stateRow(started.state);
		expect(row?.usedAt).not.toBeNull();
		expect(row?.verifier).toBe('');
	});

	it('lets exactly one of two concurrent callbacks with the same state through', async () => {
		const started = start();
		const lichess = fakeLichess();
		const [a, b] = await Promise.all([finish(started, lichess), finish(started, lichess)]);
		expect([a.ok, b.ok].sort()).toEqual([false, true]);
		expect(lichess.calls.filter((call) => call.method === 'POST')).toHaveLength(1);
		expect(db.select().from(session).all()).toHaveLength(1);
	});

	it('refuses an expired state without calling Lichess, and accepts one until its last millisecond', async () => {
		const expired = start();
		const lichess = fakeLichess();
		expect(await finish(expired, lichess, { now: NOW + OAUTH_STATE_TTL_MS })).toEqual({
			ok: false,
			reason: 'state_invalid'
		});
		expect(lichess.calls).toHaveLength(0);
		const live = start();
		expect((await finish(live, fakeLichess(), { now: NOW + OAUTH_STATE_TTL_MS - 1 })).ok).toBe(
			true
		);
	});

	it.each([
		['another browser cookie', () => start().binder],
		['no cookie', () => null],
		['an empty cookie', () => ''],
		['a malformed cookie', () => 'short'],
		['a guessed cookie', () => 'x'.repeat(43)]
	])('burns the state when the browser binding fails (%s)', async (_name, wrongBinder) => {
		const victim = start();
		const lichess = fakeLichess();
		const attempt = await completeLogin(
			db,
			victim.settings,
			ADMINS,
			input(wrongBinder(), victim.state),
			lichess.fetch
		);
		expect(attempt).toEqual({ ok: false, reason: 'state_invalid' });
		expect(lichess.calls).toHaveLength(0);
		expect(stateRow(victim.state)?.usedAt).not.toBeNull();
		// the sign-in is over for everyone, the legitimate browser included
		expect(await finish(victim, lichess)).toEqual({ ok: false, reason: 'state_invalid' });
		expect(lichess.calls).toHaveLength(0);
	});

	it('refuses an unknown or malformed state, a missing code and a Lichess error', async () => {
		const started = start();
		const lichess = fakeLichess();
		const cases: [Partial<LoginInput>, string][] = [
			[{ state: 'A'.repeat(43) }, 'state_invalid'],
			[{ state: null }, 'invalid_request'],
			[{ state: 'not a state' }, 'invalid_request'],
			[{ code: null }, 'invalid_request'],
			[{ code: 'has space' }, 'invalid_request'],
			[{ error: 'access_denied', code: null }, 'access_denied'],
			[{ error: 'server_error', code: null }, 'invalid_request']
		];
		for (const [extra, reason] of cases) {
			expect(await finish(started, lichess, extra), JSON.stringify(extra)).toEqual({
				ok: false,
				reason
			});
		}
		expect(lichess.calls).toHaveLength(0);
		expect(stateRow(started.state)?.usedAt).toBeNull();
	});

	describe('the player token is revoked on every path that obtained one', () => {
		it.each([
			['the account read answers 500', { account: json({ error: 'boom' }, 500) }],
			['the account read answers 401', { account: json({ error: 'nope' }, 401) }],
			['the account body is not JSON', { account: new Response('<html>', { status: 200 }) }],
			['the account body has the wrong shape', { account: json({ nickname: 'x' }) }],
			['the account read hits a network error', { account: new TypeError('fetch failed') }],
			[
				'the account read times out',
				{ account: Object.assign(new Error('timed out'), { name: 'TimeoutError' }) }
			],
			['the account id is one character', { account: json({ id: 'x', username: 'X' }) }],
			['the account id has a bad shape', { account: json({ id: 'a.b', username: 'a.b' }) }],
			[
				'the account id is too long',
				{ account: json({ id: 'a'.repeat(31), username: 'a'.repeat(31) }) }
			],
			['the username is not the id', { account: json({ id: 'magnus', username: 'Hikaru' }) }],
			[
				'the account is disabled',
				{ account: json({ id: 'banned', username: 'Banned', disabled: true }) }
			],
			[
				'the account is flagged',
				{ account: json({ id: 'banned', username: 'Banned', tosViolation: true }) }
			]
		])('when %s', async (_name, script) => {
			const lichess = fakeLichess(script);
			const result = await finish(start(), lichess);
			expect(result.ok).toBe(false);
			expect(lichess.revoked()).toEqual([PLAYER_TOKEN]);
			expect(db.select().from(session).all()).toHaveLength(0);
			expect(db.select().from(user).all()).toHaveLength(0);
		});

		it('also when everything succeeds, and a failed revoke does not fail the login', async () => {
			const ok = fakeLichess();
			await finish(start(), ok);
			expect(ok.revoked()).toEqual([PLAYER_TOKEN]);

			const flaky = fakeLichess({ revoke: json({ error: 'down' }, 503) });
			expect((await finish(start(), flaky)).ok).toBe(true);
			expect(flaky.revoked()).toEqual([PLAYER_TOKEN]);
		});

		it('revokes nothing when the code exchange fails (there is no token)', async () => {
			for (const token of [
				json({ error: 'invalid_grant' }, 400),
				json({ token_type: 'Bearer' }),
				new TypeError('fetch failed')
			]) {
				const lichess = fakeLichess({ token });
				expect(await finish(start(), lichess)).toEqual({
					ok: false,
					reason: 'lichess_unavailable'
				});
				expect(lichess.paths()).toEqual(['POST /api/token']);
			}
		});
	});

	describe('upstream bodies are capped at 64 KB', () => {
		const big = (init: ResponseInit = {}, bytes = 70_000) =>
			new Response(
				new ReadableStream<Uint8Array>({
					start(controller) {
						controller.enqueue(
							new TextEncoder().encode(`{"id":"${'a'.repeat(bytes)}"}`)
						);
						controller.close();
					}
				}),
				{ status: 200, ...init }
			);

		it.each([
			[
				'a declared Content-Length over the cap',
				() => big({ headers: { 'content-length': '999999' } }, 10)
			],
			['a streamed body over the cap with no Content-Length', () => big()],
			['a lying Content-Length', () => big({ headers: { 'content-length': '10' } })]
		])('refuses %s and still revokes the token', async (_name, response) => {
			const lichess = fakeLichess({ account: response });
			expect(await finish(start(), lichess)).toEqual({
				ok: false,
				reason: 'lichess_unavailable'
			});
			expect(lichess.revoked()).toEqual([PLAYER_TOKEN]);
		});
	});

	describe('flags are only ever written by the sync job', () => {
		const sessionOf = (userId: string) =>
			db
				.insert(session)
				.values({
					id: `s-${userId}`,
					userId,
					createdAt: 1,
					expiresAt: NOW * 2,
					lastSeenAt: 1
				})
				.run();
		const flags = (id: string) =>
			db
				.select({ d: user.disabled, t: user.tosViolation })
				.from(user)
				.where(eq(user.lichessId, id))
				.get();

		it.each<[string, { disabled?: boolean; tosViolation?: boolean }]>([
			['disabled', { disabled: true }],
			['tosViolation', { tosViolation: true }]
		])(
			'refuses a user already flagged here as %s, even when the account body lacks the field',
			async (_name, flag) => {
				seedUser(db, 'banned', flag);
				sessionOf('banned');
				const lichess = fakeLichess({
					account: json({ id: 'banned', username: 'Banned' })
				});
				const result = await finish(start(), lichess, { now: NOW + 1000 });
				expect(result).toEqual({ ok: false, reason: 'account_refused' });
				expect(db.select().from(session).all()).toHaveLength(0);
				expect(flags('banned')).toMatchObject({
					d: flag.disabled === true,
					t: flag.tosViolation === true
				});
				expect(lichess.revoked()).toEqual([PLAYER_TOKEN]);
				expect(
					db
						.select()
						.from(syncState)
						.where(eq(syncState.key, profileRecheckKey('banned')))
						.get()
				).toBeDefined();
			}
		);

		it.each<[string, { disabled?: boolean; tosViolation?: boolean }]>([
			['disabled', { disabled: true }],
			['tosViolation', { tosViolation: true }]
		])(
			'refuses a clean user whose account shows %s, writes no flag and queues a re-check',
			async (_name, flag) => {
				seedUser(db, 'banned');
				sessionOf('banned');
				db.insert(syncJob)
					.values({ name: 'user_profiles_top', cadenceMs: 900_000, nextRunAt: NOW * 2 })
					.run();
				const lichess = fakeLichess({
					account: json({ id: 'Banned', username: 'Banned', ...flag })
				});
				const result = await finish(start(), lichess, { now: NOW + 1000 });
				expect(result).toEqual({ ok: false, reason: 'account_refused' });
				expect(flags('banned')).toEqual({ d: false, t: false });
				expect(db.select().from(session).all()).toHaveLength(0);
				expect(
					db
						.select()
						.from(syncState)
						.where(eq(syncState.key, profileRecheckKey('banned')))
						.get()
				).toBeDefined();
				expect(db.select().from(syncJob).get()?.nextRunAt).toBe(NOW + 1000);
				expect(lichess.revoked()).toEqual([PLAYER_TOKEN]);
			}
		);

		it('creates nothing for an unknown flagged account', async () => {
			const lichess = fakeLichess({
				account: json({ id: 'banned', username: 'Banned', disabled: true })
			});
			expect(await finish(start(), lichess)).toEqual({
				ok: false,
				reason: 'account_refused'
			});
			expect(db.select().from(user).all()).toHaveLength(0);
			expect(db.select().from(session).all()).toHaveLength(0);
			expect(db.select().from(syncState).all()).toHaveLength(0);
		});
	});

	it('opens an admin-length session for an allow-listed id', async () => {
		const result = await finish(
			start(),
			fakeLichess({ account: json({ id: 'Boss', username: 'Boss' }) })
		);
		if (!result.ok) throw new Error('expected a session');
		expect(result.maxAgeSeconds).toBe(8 * 3600);
		expect(db.select().from(session).get()?.expiresAt).toBe(NOW + 1000 + 8 * 3_600_000);
	});
});

describe('Lichess load limits', () => {
	it(`runs at most ${MAX_IN_FLIGHT} sign-ins against Lichess at once and refuses the rest unclaimed`, async () => {
		let release: () => void = () => undefined;
		const gate = new Promise<void>((resolve) => (release = resolve));
		const slow = fakeLichess({
			token: async () => {
				await gate;
				return json({ token_type: 'Bearer', access_token: PLAYER_TOKEN });
			}
		});
		const [a, b, c] = [start(), start(), start()];
		const first = finish(a, slow);
		const second = finish(b, slow);
		expect(await finish(c, slow)).toEqual({ ok: false, reason: 'lichess_unavailable' });
		expect(stateRow(c.state)?.usedAt).toBeNull(); // not burned: the player can retry
		release();
		expect((await first).ok && (await second).ok).toBe(true);
		expect((await finish(c, fakeLichess())).ok).toBe(true); // slots are free again
	});

	it('refuses sign-ins while the lane is paused, and a 429 on a sign-in call pauses the lane', async () => {
		const lane = new Lane({
			userAgent: 'test (a@b.c)',
			fetch: () => Promise.reject(new Error('x'))
		});
		expect(lichessPaused()).toBe(false);
		const limited = fakeLichess({
			account: new Response('{}', { status: 429, headers: { 'retry-after': '120' } })
		});
		const started = start();
		expect(await finish(started, limited)).toEqual({
			ok: false,
			reason: 'lichess_unavailable'
		});
		expect(limited.revoked()).toEqual([PLAYER_TOKEN]);
		expect(lane.isPaused()).toBe(true);
		expect(lichessPaused()).toBe(true);

		const other = start();
		const idle = fakeLichess();
		expect(await finish(other, idle)).toEqual({ ok: false, reason: 'lichess_unavailable' });
		expect(idle.calls).toHaveLength(0);
		expect(stateRow(other.state)?.usedAt).toBeNull();
		lane.close();
		expect(lichessPaused()).toBe(false);
	});
});
