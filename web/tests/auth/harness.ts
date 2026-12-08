import { isHttpError, isRedirect, type RequestEvent } from '@sveltejs/kit';
import { vi } from 'vitest';
import { openDatabase, type Db } from '../../src/lib/server/db/connection.ts';
import { migrateDb } from '../../src/lib/server/db/migrate.ts';
import { user } from '../../src/lib/server/db/schema.ts';

export const ORIGIN = 'https://chess.example.org';
export const PLAYER_TOKEN = 'lio_playerTokenThatMustNeverLeak0123456789';
export const CLIENT_IP = '203.0.113.77';
export const AUTH_CODE = 'liu_authorizationCode0123456789abcd';
/** 32 bytes, base64: `ADMIN_SECRET_KEY` of the test deployment. */
export const ADMIN_KEY = Buffer.alloc(32, 7).toString('base64');

/** The environment of a correctly configured production deployment. */
export function stubAuthEnv(overrides: Record<string, string> = {}): void {
	const env: Record<string, string> = {
		ORIGIN,
		LICHESS_CLIENT_ID: 'chess-arena-test',
		LICHESS_BASE_URL: 'https://lichess.org',
		ADMIN_LICHESS_IDS: 'Boss, admin1',
		AUTH_INSECURE_DEV_COOKIES: '',
		NODE_ENV: 'production',
		ADMIN_SECRET_KEY: ADMIN_KEY,
		// the Cloudflare Access gate has its own tests (stepup-access.test.ts); off elsewhere, as an
		// operator would have to switch it off in production: a window, never `ADMIN_ACCESS_GATE=off`
		ADMIN_ACCESS_GATE_OFF_UNTIL: '2099-01-01T00:00:00Z',
		...overrides
	};
	for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
}

export function memoryDb(): Db {
	const database = openDatabase(':memory:');
	migrateDb(database);
	return database;
}

export function seedUser(
	database: Db,
	lichessId: string,
	extra: Partial<typeof user.$inferInsert> = {}
): void {
	database
		.insert(user)
		.values({ lichessId, username: lichessId, createdAt: 1, ...extra })
		.run();
}

export const json = (body: unknown, status = 200): Response =>
	new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

type Behavior = Response | Error | ((call: LichessCall) => Response | Promise<Response>);
export type LichessCall = {
	method: string;
	path: string;
	headers: Headers;
	body: string;
	init: RequestInit;
};

export type FakeLichess = {
	fetch: typeof fetch;
	calls: LichessCall[];
	/** The bearer tokens sent to `DELETE /api/token`. */
	revoked: () => string[];
	paths: () => string[];
};

/** A scripted Lichess: token exchange, `/api/account` and token revocation. No network. */
export function fakeLichess(
	script: Partial<Record<'token' | 'account' | 'revoke', Behavior>> = {}
): FakeLichess {
	const calls: LichessCall[] = [];
	const defaults: Record<'token' | 'account' | 'revoke', Behavior> = {
		token: json({ token_type: 'Bearer', access_token: PLAYER_TOKEN, expires_in: 31_536_000 }),
		account: json({
			id: 'magnus',
			username: 'Magnus',
			title: 'GM',
			createdAt: 1_500_000_000_000
		}),
		revoke: new Response(null, { status: 204 })
	};
	const fetchImpl = (async (input: string | URL | Request, init: RequestInit = {}) => {
		const url = new URL(String(input));
		const call: LichessCall = {
			method: init.method ?? 'GET',
			path: url.pathname,
			headers: new Headers(init.headers),
			body: String(init.body ?? ''),
			init
		};
		calls.push(call);
		const key =
			call.method === 'POST' ? 'token' : call.method === 'DELETE' ? 'revoke' : 'account';
		const behavior = script[key] ?? defaults[key];
		if (behavior instanceof Error) throw behavior;
		if (typeof behavior === 'function') return behavior(call);
		const text = await behavior.clone().text();
		return new Response(behavior.status === 204 ? null : text, {
			status: behavior.status,
			headers: behavior.headers
		});
	}) as typeof fetch;
	return {
		fetch: fetchImpl,
		calls,
		revoked: () =>
			calls
				.filter((call) => call.method === 'DELETE')
				.map((call) => call.headers.get('authorization')?.replace('Bearer ', '') ?? ''),
		paths: () => calls.map((call) => `${call.method} ${call.path}`)
	};
}

export type CookieWrite = { name: string; value?: string; options: Record<string, unknown> };

export type EventInit = {
	url: string;
	method?: string;
	headers?: Record<string, string>;
	form?: Record<string, string>;
	ip?: string | null;
	locals?: Partial<App.Locals>;
	route?: string;
};

/** A `RequestEvent` stand-in that records the cookies a handler writes. */
export function makeEvent(init: EventInit) {
	const headers = new Headers(init.headers);
	let body: BodyInit | undefined;
	if (init.form) {
		body = new URLSearchParams(init.form);
		headers.set('content-type', 'application/x-www-form-urlencoded');
	}
	const request = new Request(init.url, { method: init.method ?? 'GET', headers, body });
	const set: CookieWrite[] = [];
	const deleted: CookieWrite[] = [];
	const headersSet: Record<string, string> = {};
	const ip = init.ip === undefined ? CLIENT_IP : init.ip;
	const event = {
		request,
		url: new URL(init.url),
		params: {},
		route: { id: init.route ?? '/x' },
		locals: {
			requestId: 'req-1',
			hasSession: false,
			user: null,
			session: null,
			accessEmail: null,
			...init.locals
		},
		setHeaders: (values: Record<string, string>) => Object.assign(headersSet, values),
		getClientAddress: () => {
			if (ip === null) throw new Error('no client address');
			return ip;
		},
		cookies: {
			get: () => undefined,
			set: (name: string, value: string, options: Record<string, unknown>) =>
				set.push({ name, value, options }),
			delete: (name: string, options: Record<string, unknown>) =>
				deleted.push({ name, options })
		}
	} as unknown as RequestEvent;
	return { event, set, deleted, headersSet };
}

export type Outcome =
	| { kind: 'response'; response: Response }
	| { kind: 'redirect'; status: number; location: string }
	| { kind: 'error'; status: number; body: App.Error };

/** Runs a handler and reports a returned response, a thrown redirect or a thrown HTTP error. */
export async function outcome(run: () => unknown): Promise<Outcome> {
	try {
		return { kind: 'response', response: (await run()) as Response };
	} catch (thrown) {
		if (isRedirect(thrown)) {
			return { kind: 'redirect', status: thrown.status, location: thrown.location };
		}
		if (isHttpError(thrown)) return { kind: 'error', status: thrown.status, body: thrown.body };
		throw thrown;
	}
}

export function expectRedirect(result: Outcome): { status: number; location: string } {
	if (result.kind !== 'redirect') throw new Error(`expected a redirect, got ${result.kind}`);
	return result;
}

/** Calls a route handler with the stand-in event (the real event type is per-route). */
export const runHandler = <E>(
	handler: (event: E) => unknown,
	event: RequestEvent
): Promise<Outcome> => outcome(() => handler(event as unknown as E));

/** Makes the process's global `fetch` the scripted Lichess (the sign-in calls use the global). */
export function stubLichess(script: Parameters<typeof fakeLichess>[0] = {}): FakeLichess {
	const lichess = fakeLichess(script);
	vi.stubGlobal('fetch', lichess.fetch);
	return lichess;
}
