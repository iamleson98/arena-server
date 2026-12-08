import { createHmac, generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { isRedirect } from '@sveltejs/kit';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { handle } from '../../src/hooks.server.ts';
import { auditAccessGateOff } from '../../src/lib/server/auth/access/boot.ts';
import { accessGate, resetAccessGate } from '../../src/lib/server/auth/access/gate.ts';
import { accessGateSettings } from '../../src/lib/server/auth/access/settings.ts';
import {
	AccessVerifier,
	FAILURE_BACKOFF_MS,
	JWKS_STALE_MS,
	JWKS_TTL_MS,
	KID_REFRESH_COOLDOWN_MS,
	SKEW_SECONDS
} from '../../src/lib/server/auth/access/verifier.ts';
import { AuthConfigError } from '../../src/lib/server/auth/config.ts';
import { stepUpLimits } from '../../src/lib/server/auth/stepup/limits.ts';
import { assertStartup } from '../../src/lib/server/auth/startup.ts';
import { closeDb, db } from '../../src/lib/server/db/index.ts';
import { logger } from '../../src/lib/server/http/logger.ts';
import { migrateDb } from '../../src/lib/server/db/migrate.ts';
import { actions as verifyActions } from '../../src/routes/admin/verify/+page.server.ts';
import { ADMIN_KEY, ORIGIN, makeEvent, memoryDb, stubAuthEnv } from './harness.ts';
import { T0, adminSession, auditRows, codeAt, enrolAdmin } from './stepup-fixture.ts';
import { writeTicketKeys } from '../ticket/fixture.ts';

const TEAM = 'team.cloudflareaccess.com';
const AUD = 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90';
const CERTS_URL = `https://${TEAM}/cdn-cgi/access/certs`;
const NOW = T0;
const SECONDS = NOW / 1000;

type Pair = { privateKey: KeyObject; publicKey: KeyObject };
const newPair = (bits = 2048): Pair => generateKeyPairSync('rsa', { modulusLength: bits });
const jwkOf = (kid: string, pair: Pair, extra: Record<string, unknown> = {}) => ({
	...pair.publicKey.export({ format: 'jwk' }),
	kid,
	alg: 'RS256',
	use: 'sig',
	...extra
});

const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');

type TokenOptions = {
	pair?: Pair;
	kid?: string | null;
	header?: Record<string, unknown>;
	claims?: Record<string, unknown>;
	signature?: string;
};
function makeToken(options: TokenOptions = {}): string {
	const pair = options.pair ?? A;
	const header = {
		alg: 'RS256',
		typ: 'JWT',
		...(options.kid === null ? {} : { kid: options.kid ?? 'kid-a' }),
		...options.header
	};
	const claims = {
		iss: `https://${TEAM}`,
		aud: [AUD],
		exp: SECONDS + 600,
		iat: SECONDS - 60,
		nbf: SECONDS - 60,
		email: 'owner@example.org',
		...options.claims
	};
	const signed = `${b64(header)}.${b64(claims)}`;
	const signature =
		options.signature ??
		sign('RSA-SHA256', Buffer.from(signed), pair.privateKey).toString('base64url');
	return `${signed}.${signature}`;
}

const A = newPair();
const B = newPair();
const WEAK = newPair(1024);

type Script = (call: number) => Response | Error;
const jwks = (...keys: unknown[]) => Response.json({ keys, public_cert: {}, public_certs: [] });

function stubCerts(script: Script) {
	const calls: { url: string; init: RequestInit }[] = [];
	vi.stubGlobal('fetch', async (input: string | URL | Request, init: RequestInit = {}) => {
		calls.push({ url: String(input), init });
		const result = script(calls.length);
		if (result instanceof Error) throw result;
		return result;
	});
	return calls;
}

/** A token that outlives the hour-long key cache. */
const enduring = () => makeToken({ claims: { exp: SECONDS + 86_400 } });

const verifier = () => new AccessVerifier({ teamDomain: TEAM, aud: AUD });

beforeEach(() => {
	resetAccessGate();
});
afterEach(() => {
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
});

describe('Cloudflare Access assertion', () => {
	it('accepts a valid token, and fetches the team certs exactly once for the whole hour', async () => {
		const calls = stubCerts(() => jwks(jwkOf('kid-a', A)));
		const v = verifier();
		expect(await v.verify(enduring(), NOW)).toEqual({ ok: true, email: 'owner@example.org' });
		expect(await v.verify(enduring(), NOW + JWKS_TTL_MS - 1)).toMatchObject({ ok: true });
		expect(calls).toHaveLength(1);
		expect(calls[0]!.url).toBe(CERTS_URL);
		expect(calls[0]!.init).toMatchObject({ redirect: 'error' });
	});

	it('accepts the audience as a string or among several, and a token without an email', async () => {
		stubCerts(() => jwks(jwkOf('kid-a', A)));
		const v = verifier();
		const token = (claims: Record<string, unknown>) => makeToken({ claims });
		expect((await v.verify(token({ aud: AUD }), NOW)).ok).toBe(true);
		expect((await v.verify(token({ aud: ['other', AUD] }), NOW)).ok).toBe(true);
		expect(await v.verify(token({ email: undefined }), NOW)).toEqual({ ok: true, email: null });
		expect(await v.verify(token({ email: 'a\nb@example.org' }), NOW)).toEqual({
			ok: true,
			email: 'ab@example.org'
		});
		expect(await v.verify(token({ email: 'x'.repeat(300) }), NOW)).toEqual({
			ok: true,
			email: null
		});
	});

	it.each([
		['no header', undefined, 'missing'],
		['empty', '', 'missing'],
		['not a JWT', 'abc', 'malformed'],
		['two segments', 'a.b', 'malformed'],
		['four segments', 'a.b.c.d', 'malformed'],
		['bad characters', 'a b.c.d', 'malformed'],
		[
			'an empty signature (alg none)',
			`${b64({ alg: 'none' })}.${b64({ aud: AUD })}.`,
			'malformed'
		],
		['header that is not JSON', `${'!!'}.x.y`, 'malformed'],
		['a header without kid', makeToken({ kid: null }), 'malformed'],
		['a huge token', `${'a'.repeat(9000)}.b.c`, 'malformed']
	])('refuses %s', async (_name, token, reason) => {
		stubCerts(() => jwks(jwkOf('kid-a', A)));
		expect(await verifier().verify(token, NOW)).toEqual({ ok: false, reason });
	});

	it.each([
		['alg none', { alg: 'none' }],
		['alg HS256', { alg: 'HS256' }],
		['alg RS384', { alg: 'RS384' }],
		['alg ES256', { alg: 'ES256' }],
		['alg in another case', { alg: 'rs256' }]
	])('refuses %s without even fetching keys', async (_name, header) => {
		const calls = stubCerts(() => jwks(jwkOf('kid-a', A)));
		const token = makeToken({ header, signature: 'c2ln' });
		expect(await verifier().verify(token, NOW)).toEqual({ ok: false, reason: 'bad_algorithm' });
		expect(calls).toHaveLength(0);
	});

	it('is not fooled by an HMAC signature made with the public key as the secret (alg confusion)', async () => {
		stubCerts(() => jwks(jwkOf('kid-a', A)));
		const pem = A.publicKey.export({ format: 'pem', type: 'spki' });
		const body = `${b64({ alg: 'HS256', kid: 'kid-a' })}.${b64({ iss: `https://${TEAM}`, aud: [AUD], exp: SECONDS + 600 })}`;
		const hmac = createHmac('sha256', pem).update(body).digest('base64url');
		expect(await verifier().verify(`${body}.${hmac}`, NOW)).toEqual({
			ok: false,
			reason: 'bad_algorithm'
		});
		// ... nor when it claims RS256 over that HMAC
		const claimed = `${b64({ alg: 'RS256', kid: 'kid-a' })}.${b64({ iss: `https://${TEAM}`, aud: [AUD], exp: SECONDS + 600 })}`;
		const forged = createHmac('sha256', pem).update(claimed).digest('base64url');
		expect(await verifier().verify(`${claimed}.${forged}`, NOW)).toEqual({
			ok: false,
			reason: 'bad_signature'
		});
	});

	it('refuses a bad signature: another key, a tampered payload, a damaged signature', async () => {
		stubCerts(() => jwks(jwkOf('kid-a', A)));
		const v = verifier();
		expect(await v.verify(makeToken({ pair: B }), NOW)).toEqual({
			ok: false,
			reason: 'bad_signature'
		});
		const good = makeToken();
		const [head, , sig] = good.split('.') as [string, string, string];
		const forgedBody = b64({
			iss: `https://${TEAM}`,
			aud: [AUD],
			exp: SECONDS + 999_999,
			email: 'evil@example.org'
		});
		expect(await v.verify(`${head}.${forgedBody}.${sig}`, NOW)).toEqual({
			ok: false,
			reason: 'bad_signature'
		});
		expect((await v.verify(`${good.slice(0, -4)}AAAA`, NOW)).ok).toBe(false);
		expect((await v.verify(`${good.slice(0, -2)}`, NOW)).ok).toBe(false);
	});

	it('checks audience, issuer and the time window (60 s skew)', async () => {
		stubCerts(() => jwks(jwkOf('kid-a', A)));
		const v = verifier();
		const check = (claims: Record<string, unknown>, at = NOW) =>
			v.verify(makeToken({ claims }), at);
		expect(await check({ aud: ['another-application'] })).toEqual({
			ok: false,
			reason: 'bad_audience'
		});
		expect(await check({ aud: [] })).toEqual({ ok: false, reason: 'bad_audience' });
		expect(await check({ iss: 'https://evil.cloudflareaccess.com' })).toEqual({
			ok: false,
			reason: 'bad_issuer'
		});
		expect(await check({ iss: `https://${TEAM}/` })).toEqual({
			ok: false,
			reason: 'bad_issuer'
		});
		expect(await check({ iss: undefined })).toEqual({ ok: false, reason: 'malformed' });
		expect(await check({ exp: undefined })).toEqual({ ok: false, reason: 'malformed' });
		expect(await check({ exp: 'soon' })).toEqual({ ok: false, reason: 'malformed' });

		// exp: honoured until 60 s after it
		const exp = SECONDS + 100;
		expect((await check({ exp }, (exp + SKEW_SECONDS - 1) * 1000)).ok).toBe(true);
		expect(await check({ exp }, (exp + SKEW_SECONDS) * 1000)).toEqual({
			ok: false,
			reason: 'expired'
		});
		expect(await check({ exp: SECONDS - 3600 })).toEqual({ ok: false, reason: 'expired' });
		// nbf: honoured from 60 s before it
		const nbf = SECONDS + 500;
		expect((await check({ nbf }, (nbf - SKEW_SECONDS) * 1000)).ok).toBe(true);
		expect(await check({ nbf }, (nbf - SKEW_SECONDS - 1) * 1000)).toEqual({
			ok: false,
			reason: 'not_yet_valid'
		});
	});

	it('follows a key rotation: an unknown kid refreshes the certs, but at most once a minute', async () => {
		let rotated = false;
		const calls = stubCerts(() =>
			rotated ? jwks(jwkOf('kid-a', A), jwkOf('kid-b', B)) : jwks(jwkOf('kid-a', A))
		);
		const v = verifier();
		expect((await v.verify(makeToken(), NOW)).ok).toBe(true);
		const withB = makeToken({ pair: B, kid: 'kid-b' });
		rotated = true;
		// too soon after the last fetch: refused without a request
		expect(await v.verify(withB, NOW + 1000)).toEqual({ ok: false, reason: 'unknown_key' });
		expect(calls).toHaveLength(1);
		// a minute later the unknown kid triggers one refresh, which finds the new key
		expect((await v.verify(withB, NOW + KID_REFRESH_COOLDOWN_MS)).ok).toBe(true);
		expect(calls).toHaveLength(2);
		expect((await v.verify(makeToken(), NOW + KID_REFRESH_COOLDOWN_MS + 1)).ok).toBe(true);
		expect(calls).toHaveLength(2);
	});

	it('does not let bogus kids turn into a flood of fetches', async () => {
		const calls = stubCerts(() => jwks(jwkOf('kid-a', A)));
		const v = verifier();
		await v.verify(makeToken(), NOW);
		for (let i = 0; i < 50; i += 1) {
			expect((await v.verify(makeToken({ kid: `bogus-${i}` }), NOW + 1000 + i)).ok).toBe(
				false
			);
		}
		expect(calls).toHaveLength(1);
		await v.verify(makeToken({ kid: 'bogus-x' }), NOW + KID_REFRESH_COOLDOWN_MS);
		expect(calls).toHaveLength(2);
	});

	it('shares one fetch between concurrent requests', async () => {
		const calls = stubCerts(() => jwks(jwkOf('kid-a', A)));
		const v = verifier();
		const verdicts = await Promise.all(
			Array.from({ length: 10 }, () => v.verify(makeToken(), NOW))
		);
		expect(verdicts.every((verdict) => verdict.ok)).toBe(true);
		expect(calls).toHaveLength(1);
	});

	it('fails closed when the certs cannot be fetched and there is nothing cached', async () => {
		for (const script of [
			() => new Error('network down'),
			() => new Response('nope', { status: 503 }),
			() => new Response('not json', { status: 200 }),
			() => Response.json({ keys: 'nope' }),
			() => jwks(),
			() => jwks({ kty: 'RSA', kid: 'kid-a' }),
			() => jwks(jwkOf('kid-a', WEAK)),
			() => new Response('x'.repeat(300 * 1024))
		] as Script[]) {
			stubCerts(script);
			expect(await verifier().verify(makeToken(), NOW)).toEqual({
				ok: false,
				reason: 'keys_unavailable'
			});
		}
	});

	it('survives an outage on stale keys for 15 minutes past the hour, then fails closed', async () => {
		let up = true;
		const calls = stubCerts(() => (up ? jwks(jwkOf('kid-a', A)) : new Error('down')));
		const v = verifier();
		expect((await v.verify(enduring(), NOW)).ok).toBe(true);
		up = false;
		const late = NOW + JWKS_TTL_MS;
		expect((await v.verify(enduring(), late)).ok).toBe(true); // refresh failed, stale keys served
		expect(calls).toHaveLength(2);
		// the outage is not hammered: no new attempt inside the back-off
		expect((await v.verify(enduring(), late + 1000)).ok).toBe(true);
		expect(calls).toHaveLength(2);
		expect((await v.verify(enduring(), late + FAILURE_BACKOFF_MS)).ok).toBe(true);
		expect(calls).toHaveLength(3);
		const tooOld = NOW + JWKS_TTL_MS + JWKS_STALE_MS;
		expect(await v.verify(enduring(), tooOld)).toEqual({
			ok: false,
			reason: 'keys_unavailable'
		});
		// and recovers as soon as the certs are back
		up = true;
		expect((await v.verify(enduring(), tooOld + FAILURE_BACKOFF_MS)).ok).toBe(true);
	});

	it('skips unusable keys but keeps the good ones', async () => {
		stubCerts(() =>
			jwks(
				jwkOf('weak', WEAK),
				{ kty: 'EC', kid: 'ec', crv: 'P-256', x: 'a', y: 'b' },
				jwkOf('wrong-alg', B, { alg: 'RS512' }),
				jwkOf('encryption', B, { use: 'enc' }),
				{ kid: 'garbage' },
				jwkOf('kid-a', A)
			)
		);
		const v = verifier();
		expect((await v.verify(makeToken(), NOW)).ok).toBe(true);
		expect(
			(await v.verify(makeToken({ pair: WEAK, kid: 'weak' }), NOW + KID_REFRESH_COOLDOWN_MS))
				.ok
		).toBe(false);
	});
});

describe('Access settings', () => {
	const GOOD = { NODE_ENV: 'production', ACCESS_TEAM_DOMAIN: TEAM, ACCESS_AUD: AUD };

	it('is on when both variables are set, in any environment', () => {
		expect(accessGateSettings(GOOD)).toEqual({
			mode: 'on',
			teamDomain: TEAM,
			aud: AUD,
			allowServiceTokens: false
		});
		expect(
			accessGateSettings({ ACCESS_TEAM_DOMAIN: ` ${TEAM.toUpperCase()} `, ACCESS_AUD: AUD })
		).toEqual({
			mode: 'on',
			teamDomain: TEAM,
			aud: AUD,
			allowServiceTokens: false
		});
		expect(
			accessGateSettings({ ...GOOD, ADMIN_ACCESS_ALLOW_SERVICE_TOKENS: 'true' })
		).toMatchObject({
			allowServiceTokens: true
		});
	});

	it('is off on a dev server without the variables, and with ADMIN_ACCESS_GATE=off there', () => {
		expect(accessGateSettings({})).toEqual({ mode: 'off', reason: 'not-configured' });
		expect(
			accessGateSettings({ NODE_ENV: 'development', ORIGIN: 'http://localhost:3003' })
		).toEqual({ mode: 'off', reason: 'not-configured' });
		expect(accessGateSettings({ NODE_ENV: 'development', ADMIN_ACCESS_GATE: ' OFF ' })).toEqual(
			{
				mode: 'off',
				reason: 'explicit'
			}
		);
	});

	it('refuses ADMIN_ACCESS_GATE=off in production, however the rest is set', () => {
		for (const env of [
			{ NODE_ENV: 'production', ADMIN_ACCESS_GATE: 'off' },
			{ ...GOOD, ADMIN_ACCESS_GATE: 'off' },
			{ ORIGIN: 'https://chess.example.org', ADMIN_ACCESS_GATE: 'OFF' }
		]) {
			expect(() => accessGateSettings(env)).toThrow(/refused in production/);
		}
	});

	describe('the ADMIN_ACCESS_GATE_OFF_UNTIL window', () => {
		const NOW = Date.parse('2026-11-18T10:00:00Z');
		const prod = (until: string, extra: Record<string, string> = {}) => ({
			NODE_ENV: 'production',
			ADMIN_ACCESS_GATE_OFF_UNTIL: until,
			...extra
		});

		it('switches the gate off until the given time, even where the Access variables are set', () => {
			const until = Date.parse('2026-11-18T18:00:00Z');
			expect(accessGateSettings(prod('2026-11-18T18:00:00Z'), NOW)).toEqual({
				mode: 'off',
				reason: 'temporary',
				until
			});
			expect(accessGateSettings(prod('2026-11-18T19:00:00+01:00', GOOD), NOW)).toMatchObject({
				mode: 'off',
				until
			});
			expect(accessGateSettings(prod('2026-11-18T18:00:00Z'), until - 1)).toMatchObject({
				mode: 'off'
			});
		});

		it('is an error once the time has passed, never a quiet return to "on"', () => {
			const until = Date.parse('2026-11-18T18:00:00Z');
			expect(() => accessGateSettings(prod('2026-11-18T18:00:00Z', GOOD), until)).toThrow(
				/passed/
			);
			expect(() => accessGateSettings(prod('2026-11-18T09:00:00Z'), NOW)).toThrow(/passed/);
		});

		it.each([
			'tomorrow',
			'2026-11-18',
			'1795000000000',
			'2026-11-18 18:00:00',
			'2026-13-45T00:00:00Z'
		])('refuses %j as a time', (value) => {
			expect(() => accessGateSettings(prod(value), NOW)).toThrow(/ISO time/);
		});

		it('writes a hash-chained audit row at boot, and only while the window is open', () => {
			const database = memoryDb();
			const env = prod('2026-11-18T18:00:00Z');
			expect(auditAccessGateOff(database, env, NOW)).toBe(true);
			expect(auditRows(database)).toHaveLength(1);
			expect(auditRows(database)[0]).toMatchObject({
				actor: 'system',
				action: 'admin.access_gate.off',
				payload: {
					until: Date.parse('2026-11-18T18:00:00Z'),
					untilIso: '2026-11-18T18:00:00.000Z'
				}
			});
			expect(auditAccessGateOff(database, { ...GOOD }, NOW)).toBe(false);
			expect(auditAccessGateOff(database, { NODE_ENV: 'development' }, NOW)).toBe(false);
			expect(auditRows(database)).toHaveLength(1);
			expect(() => auditAccessGateOff(database, prod('2026-11-18T09:00:00Z'), NOW)).toThrow(
				/passed/
			);
		});
	});

	it.each([
		['production without the variables', { NODE_ENV: 'production' }],
		['an https ORIGIN without the variables', { ORIGIN: 'https://chess.example.org' }],
		['only the audience', { NODE_ENV: 'production', ACCESS_AUD: AUD }],
		['only the team domain', { ACCESS_TEAM_DOMAIN: TEAM }],
		['a team domain with a scheme', { ...GOOD, ACCESS_TEAM_DOMAIN: `https://${TEAM}` }],
		['a team domain with a path', { ...GOOD, ACCESS_TEAM_DOMAIN: `${TEAM}/x` }],
		['a team domain with a port', { ...GOOD, ACCESS_TEAM_DOMAIN: `${TEAM}:443` }],
		['a one-label team domain', { ...GOOD, ACCESS_TEAM_DOMAIN: 'localhost' }],
		['an audience with spaces', { ...GOOD, ACCESS_AUD: 'not an audience tag' }],
		['a short audience', { ...GOOD, ACCESS_AUD: 'abc' }],
		['a switch value other than off', { ...GOOD, ADMIN_ACCESS_GATE: 'false' }],
		['a switch value of on', { ...GOOD, ADMIN_ACCESS_GATE: 'on' }],
		[
			'a service-token switch that is not a boolean',
			{ ...GOOD, ADMIN_ACCESS_ALLOW_SERVICE_TOKENS: 'yes' }
		]
	])('refuses %s', (_name, env) => {
		expect(() => accessGateSettings(env)).toThrow(AuthConfigError);
	});
});

describe('startup in production', () => {
	const GOOD = {
		NODE_ENV: 'production',
		ORIGIN: ORIGIN,
		HOST: '127.0.0.1',
		ADDRESS_HEADER: 'CF-Connecting-IP',
		ADMIN_USER_IDS: '1',
		MAIL_TRANSPORT: 'smtp',
		SMTP_HOST: 'smtp.example.org',
		MAIL_FROM: 'no-reply@chess.example.org',
		ADMIN_SECRET_KEY: ADMIN_KEY,
		ACCESS_TEAM_DOMAIN: TEAM,
		ACCESS_AUD: AUD,
		...writeTicketKeys().env
	};
	const refusal = (env: Record<string, string | undefined>) => {
		try {
			assertStartup({ ...GOOD, ...env });
		} catch (error) {
			return error instanceof AuthConfigError
				? error.message
				: `wrong error: ${String(error)}`;
		}
		return null;
	};

	it('starts with the Access gate configured', () => {
		expect(refusal({})).toBeNull();
		expect(refusal({ ADMIN_STEPUP_MINUTES: '5' })).toBeNull();
	});

	it('refuses to start without ACCESS_AUD and ACCESS_TEAM_DOMAIN', () => {
		expect(refusal({ ACCESS_AUD: undefined, ACCESS_TEAM_DOMAIN: undefined })).toMatch(
			/ACCESS_AUD/
		);
		expect(refusal({ ACCESS_AUD: undefined })).toMatch(/together/);
		expect(refusal({ ACCESS_TEAM_DOMAIN: 'bad host' })).toMatch(/ACCESS_TEAM_DOMAIN/);
		expect(refusal({ ADMIN_ACCESS_GATE: 'maybe' })).toMatch(/ADMIN_ACCESS_GATE/);
	});

	it('refuses ADMIN_ACCESS_GATE=off, with or without the Access variables', () => {
		expect(refusal({ ADMIN_ACCESS_GATE: 'off' })).toMatch(/refused in production/);
		expect(
			refusal({
				ACCESS_AUD: undefined,
				ACCESS_TEAM_DOMAIN: undefined,
				ADMIN_ACCESS_GATE: 'off'
			})
		).toMatch(/ADMIN_ACCESS_GATE_OFF_UNTIL/);
	});

	describe('ADMIN_ACCESS_GATE_OFF_UNTIL', () => {
		const NOW = Date.parse('2026-11-18T10:00:00Z');
		const start = (env: Record<string, string | undefined>) => {
			try {
				assertStartup(
					{ ...GOOD, ACCESS_AUD: undefined, ACCESS_TEAM_DOMAIN: undefined, ...env },
					NOW
				);
			} catch (error) {
				return error instanceof AuthConfigError
					? error.message
					: `wrong error: ${String(error)}`;
			}
			return null;
		};

		it('starts for a window of at most 24 hours and warns loudly', () => {
			const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
			expect(start({ ADMIN_ACCESS_GATE_OFF_UNTIL: '2026-11-19T10:00:00Z' })).toBeNull();
			expect(warn).toHaveBeenCalledTimes(1);
			expect(String(warn.mock.calls[0]![1])).toContain('NO Cloudflare Access gate');
			warn.mockClear();
			expect(refusal({})).toBeNull();
			expect(warn).not.toHaveBeenCalled();
		});

		it('refuses a window longer than 24 hours, one that has passed and a malformed one', () => {
			expect(start({ ADMIN_ACCESS_GATE_OFF_UNTIL: '2026-11-19T10:00:01Z' })).toMatch(
				/24 hours/
			);
			expect(start({ ADMIN_ACCESS_GATE_OFF_UNTIL: '2026-11-18T09:59:59Z' })).toMatch(
				/passed/
			);
			expect(start({ ADMIN_ACCESS_GATE_OFF_UNTIL: 'soon' })).toMatch(/ISO time/);
		});
	});

	it('refuses a missing or malformed ADMIN_SECRET_KEY and a bad step-up length', () => {
		expect(refusal({ ADMIN_SECRET_KEY: undefined })).toMatch(/ADMIN_SECRET_KEY/);
		expect(refusal({ ADMIN_SECRET_KEY: 'short' })).toMatch(/ADMIN_SECRET_KEY/);
		expect(refusal({ ADMIN_STEPUP_MINUTES: '0' })).toMatch(/ADMIN_STEPUP_MINUTES/);
		expect(refusal({ ADMIN_STEPUP_MINUTES: '6' })).toMatch(/ADMIN_STEPUP_MINUTES/);
		expect(
			refusal({ ADMIN_SECRET_KEY_PREVIOUS: Buffer.alloc(32, 5).toString('base64') })
		).toBeNull();
		expect(refusal({ ADMIN_SECRET_KEY_PREVIOUS: ADMIN_KEY })).toMatch(
			/ADMIN_SECRET_KEY_PREVIOUS/
		);
		expect(refusal({ ADMIN_SECRET_KEY: undefined, ADMIN_ACCESS_GATE: 'maybe' })).toMatch(
			/ADMIN_SECRET_KEY.*ADMIN_ACCESS_GATE/
		);
	});

	it('checks ADMIN_ACCESS_EMAILS: well formed, every admin listed, nobody else', () => {
		expect(refusal({ ADMIN_ACCESS_EMAILS: '1=boss@example.org' })).toBeNull();
		for (const bad of [
			'1',
			'1=',
			'1=not-an-email',
			'Not Valid=a@b.co',
			'1=a@b.co,1=c@d.co',
			'1=a@b.co,901=g@b.co', // 901 is not an admin
			'1=a@b.co=c'
		]) {
			expect(refusal({ ADMIN_ACCESS_EMAILS: bad }), bad).toMatch(/ADMIN_ACCESS_EMAILS/);
		}
		expect(
			refusal({
				ADMIN_USER_IDS: '1,900',
				ADMIN_ACCESS_EMAILS: '1=boss@example.org'
			})
		).toMatch(/every ADMIN_USER_IDS/);
	});

	it('leaves a plain dev server alone', () => {
		expect(() =>
			assertStartup({ NODE_ENV: 'development', ORIGIN: 'http://localhost:3003' })
		).not.toThrow();
	});
});

describe('the gate on /admin/** through the hook', () => {
	beforeEach(() => {
		stubAuthEnv({
			DATABASE_PATH: ':memory:',
			ADMIN_ACCESS_GATE_OFF_UNTIL: '',
			ACCESS_TEAM_DOMAIN: TEAM,
			ACCESS_AUD: AUD
		});
		closeDb();
		migrateDb(db());
		vi.useFakeTimers({ toFake: ['Date'] });
		vi.setSystemTime(T0);
	});
	afterEach(() => {
		vi.useRealTimers();
		closeDb();
		for (const limiter of Object.values(stepUpLimits)) limiter.reset();
	});

	// `route` is what the router matched: an open admin route unless a test says otherwise
	const run = async (
		path: string,
		headers: Record<string, string> = {},
		method = 'GET',
		route = '/admin/verify'
	) => {
		let reached = false;
		const made = makeEvent({
			url: `${ORIGIN}${path}`,
			route,
			method,
			headers: {
				...(method === 'GET' ? {} : { origin: ORIGIN, 'sec-fetch-site': 'same-origin' }),
				...headers
			},
			form: method === 'GET' ? undefined : {}
		});
		const response = await handle({
			event: made.event,
			resolve: (async () => {
				reached = true;
				return new Response('ok');
			}) as Parameters<typeof handle>[0]['resolve']
		});
		return { response, reached, made };
	};

	it('refuses every /admin/** request without a valid assertion, before the session is read', async () => {
		const calls = stubCerts(() => jwks(jwkOf('kid-a', A)));
		const { token } = (enrolAdmin(db()), adminSession(db()));
		const cookie = { cookie: `__Host-session=${token}` };
		for (const [headers, label] of [
			[{}, 'no assertion'],
			[{ 'cf-access-jwt-assertion': 'garbage' }, 'garbage'],
			[{ 'cf-access-jwt-assertion': makeToken({ pair: B }) }, 'another key'],
			[
				{ 'cf-access-jwt-assertion': makeToken({ claims: { aud: ['x'] } }) },
				'another application'
			],
			[
				{ 'cf-access-jwt-assertion': makeToken({ claims: { exp: SECONDS - 3600 } }) },
				'expired'
			]
		] as const) {
			for (const path of [
				'/admin',
				'/admin/season',
				'/%61dmin/x',
				'/en/admin/x',
				'/admin/verify'
			]) {
				const { response, reached, made } = await run(path, { ...cookie, ...headers });
				expect(response.status, `${label} ${path}`).toBe(403);
				expect(await response.json()).toEqual({
					error: 'forbidden',
					code: 'forbidden',
					message: 'Forbidden'
				});
				expect(reached).toBe(false);
				expect(made.event.locals).toMatchObject({
					hasSession: false,
					user: null,
					accessEmail: null
				});
			}
		}
		expect(calls.length).toBeLessThanOrEqual(2);
		// a cookie holder who also cannot present Access is refused on a mutation too
		const post = await run(
			'/admin/verify',
			{ ...cookie, 'cf-access-jwt-assertion': 'garbage' },
			'POST'
		);
		expect(post.response.status).toBe(403);
	});

	it('lets a valid assertion through to the session checks and records the identity', async () => {
		stubCerts(() => jwks(jwkOf('kid-a', A)));
		const assertion = { 'cf-access-jwt-assertion': makeToken() };
		const anonymous = await run('/admin/season', assertion);
		expect(anonymous.response.status).toBe(401); // Access passed, but nobody is signed in
		expect(anonymous.made.event.locals.accessEmail).toBe('owner@example.org');

		const { token } = (enrolAdmin(db()), adminSession(db()));
		const signedIn = await run('/admin/season', {
			...assertion,
			cookie: `__Host-session=${token}`
		});
		expect(signedIn.reached).toBe(true);
	});

	it('answers 503, not an open door, when the team keys cannot be fetched', async () => {
		stubCerts(() => new Error('down'));
		const down = await run('/admin/season', { 'cf-access-jwt-assertion': makeToken() });
		expect(down.response.status).toBe(503);
		expect(down.reached).toBe(false);
	});

	it('does not ask for the assertion outside /admin/**', async () => {
		const calls = stubCerts(() => new Error('not called'));
		for (const path of [
			'/',
			'/standings',
			'/en/standings',
			'/api/me',
			'/healthz',
			'/auth/google',
			'/administrator'
		]) {
			const { response } = await run(path);
			expect(response.status, path).not.toBe(403);
		}
		expect(calls).toHaveLength(0);
	});

	it('fails closed on /admin/** when the environment is misconfigured at run time', async () => {
		vi.stubEnv('ACCESS_AUD', '');
		const result = await accessGate(
			new Request(`${ORIGIN}/admin/x`),
			'/admin/x',
			{ accessEmail: null },
			NOW,
			{
				NODE_ENV: 'production',
				ACCESS_TEAM_DOMAIN: TEAM
			}
		);
		expect(result?.status).toBe(503);
		expect(
			await accessGate(
				new Request(`${ORIGIN}/standings`),
				'/standings',
				{ accessEmail: null },
				NOW,
				{}
			)
		).toBeNull();
	});

	it('refuses a service token (no email) unless ADMIN_ACCESS_ALLOW_SERVICE_TOKENS=true', async () => {
		stubCerts(() => jwks(jwkOf('kid-a', A)));
		const { token } = (enrolAdmin(db()), adminSession(db()));
		const headers = {
			cookie: `__Host-session=${token}`,
			'cf-access-jwt-assertion': makeToken({ claims: { email: undefined } })
		};
		const refused = await run('/admin/season', headers);
		expect(refused.response.status).toBe(403);
		expect(refused.reached).toBe(false);
		vi.stubEnv('ADMIN_ACCESS_ALLOW_SERVICE_TOKENS', 'true');
		const allowed = await run('/admin/season', headers);
		expect(allowed.reached).toBe(true);
		expect(allowed.made.event.locals.accessEmail).toBeNull();
	});

	describe('ADMIN_ACCESS_EMAILS', () => {
		const MAP = '1=owner@example.org, 900=Other@Example.org';
		const visit = async (email: string | undefined) => {
			stubCerts(() => jwks(jwkOf('kid-a', A)));
			vi.stubEnv('ADMIN_ACCESS_EMAILS', MAP);
			const { token } = (enrolAdmin(db()), adminSession(db()));
			return run('/admin/season', {
				cookie: `__Host-session=${token}`,
				'cf-access-jwt-assertion': makeToken({ claims: { email } })
			});
		};

		it('lets an admin through only as the email mapped to them (case does not matter)', async () => {
			expect((await visit('owner@example.org')).reached).toBe(true);
			expect((await visit('OWNER@example.org')).reached).toBe(true);
		});

		it("refuses another person's Access identity on an admin's session", async () => {
			for (const email of ['other@example.org', 'owner@example.org.evil.example']) {
				const result = await visit(email);
				expect(result.reached, email).toBe(false);
				expect(result.response.status).toBe(403);
				expect(await result.response.json()).toMatchObject({ code: 'forbidden' });
			}
		});

		it('refuses a mapped admin who comes with a service token, even where those are allowed', async () => {
			vi.stubEnv('ADMIN_ACCESS_ALLOW_SERVICE_TOKENS', 'true');
			const result = await visit(undefined);
			expect(result.reached).toBe(false);
			expect(result.response.status).toBe(403);
		});

		it('is not enforced while the Access gate is off, and a broken map fails closed', async () => {
			vi.stubEnv('ADMIN_ACCESS_GATE_OFF_UNTIL', '2099-01-01T00:00:00Z');
			vi.stubEnv('ADMIN_ACCESS_EMAILS', MAP);
			const { token } = (enrolAdmin(db()), adminSession(db()));
			const off = await run('/admin/season', { cookie: `__Host-session=${token}` });
			expect(off.reached).toBe(true);

			vi.stubEnv('ADMIN_ACCESS_GATE_OFF_UNTIL', '');
			stubCerts(() => jwks(jwkOf('kid-a', A)));
			vi.stubEnv('ADMIN_ACCESS_EMAILS', '1=owner@example.org');
			const broken = await run('/admin/season', {
				cookie: `__Host-session=${token}`,
				'cf-access-jwt-assertion': makeToken()
			});
			expect(broken.reached).toBe(false);
			expect(broken.response.status).toBe(503);
		});
	});

	it("answers a form-action fetch with SvelteKit's error protocol, not a body enhance reads as success", async () => {
		const action = { 'x-sveltekit-action': 'true' };
		stubCerts(() => jwks(jwkOf('kid-a', A)));
		const refused = await run('/admin/verify', action, 'POST');
		expect(refused.response.status).toBe(403);
		expect(await refused.response.json()).toEqual({
			type: 'error',
			error: { message: 'Forbidden', code: 'forbidden' }
		});
		stubCerts(() => new Error('down'));
		resetAccessGate();
		const down = await run(
			'/admin/verify',
			{ ...action, 'cf-access-jwt-assertion': makeToken() },
			'POST'
		);
		expect(down.response.status).toBe(503);
		expect(await down.response.json()).toMatchObject({
			type: 'error',
			error: { code: 'unavailable' }
		});
	});

	it('writes the Access email into the step-up audit rows', async () => {
		stubCerts(() => jwks(jwkOf('kid-a', A)));
		const { token } = (enrolAdmin(db()), adminSession(db()));
		const made = makeEvent({
			url: `${ORIGIN}/admin/verify`,
			method: 'POST',
			headers: {
				origin: ORIGIN,
				'sec-fetch-site': 'same-origin',
				cookie: `__Host-session=${token}`,
				'cf-access-jwt-assertion': makeToken({ claims: { email: 'Ops@Example.org' } })
			},
			form: { code: codeAt(Date.now()), returnTo: '/admin' },
			route: '/admin/verify'
		});
		await handle({
			event: made.event,
			resolve: (async () => {
				try {
					await verifyActions.default(made.event as never);
				} catch (thrown) {
					if (!isRedirect(thrown)) throw thrown; // the 303 after a successful step-up
				}
				return new Response('ok');
			}) as Parameters<typeof handle>[0]['resolve']
		});
		expect(auditRows(db()).map((row) => row.payload)).toEqual([
			expect.objectContaining({ accessEmail: 'Ops@Example.org' })
		]);
	});
});
