import { isHttpError, isRedirect, type RequestEvent } from '@sveltejs/kit';
import { vi } from 'vitest';
import { openDatabase, type Db } from '../../src/lib/server/db/connection.ts';
import { readCookie } from '../../src/lib/server/auth/cookies.ts';
import { migrateDb } from '../../src/lib/server/db/migrate.ts';
import { user } from '../../src/lib/server/db/schema.ts';
import { nameKey } from '../../src/lib/schemas/profile.ts';

export const ORIGIN = 'https://chess.example.org';
export const CLIENT_IP = '203.0.113.77';
/** 32 bytes, base64: `ADMIN_SECRET_KEY` of the test deployment. */
export const ADMIN_KEY = Buffer.alloc(32, 7).toString('base64');
/** The admins of the test deployment (`ADMIN_USER_IDS`). */
export const ADMIN_ID = 1;
export const SECOND_ADMIN_ID = 900;

/** The environment of a correctly configured production deployment (Google sign-in off). */
export function stubAuthEnv(overrides: Record<string, string> = {}): void {
	const env: Record<string, string> = {
		ORIGIN,
		ADMIN_USER_IDS: `${ADMIN_ID}, ${SECOND_ADMIN_ID}`,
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

/** A user row as sign-up leaves it (display name `player<id>` unless given). */
export function seedUser(
	database: Db,
	id: number,
	extra: Partial<typeof user.$inferInsert> = {}
): void {
	const displayName = extra.displayName ?? `player${id}`;
	database
		.insert(user)
		.values({
			id,
			displayName,
			nameKey: nameKey(displayName),
			birthDate: '2000-01-01',
			rulesAcceptedAt: 1,
			createdAt: 1,
			...extra
		})
		.run();
}

export const json = (body: unknown, status = 200): Response =>
	new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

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
			get: (name: string) => readCookie(headers.get('cookie'), name) ?? undefined,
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
