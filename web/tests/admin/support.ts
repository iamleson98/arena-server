import { isHttpError, isRedirect, type RequestEvent } from '@sveltejs/kit';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { vi } from 'vitest';
import { handle } from '../../src/hooks.server.ts';
import { closeDb, db } from '../../src/lib/server/db/index.ts';
import { userActor } from '../../src/lib/server/db/ids.ts';
import { migrateDb } from '../../src/lib/server/db/migrate.ts';
import { ORIGIN, makeEvent, stubAuthEnv } from '../auth/harness.ts';
import { adminSession, enrolAdmin } from '../auth/stepup-fixture.ts';

/** The enrolled admin's user id, and the audit actor it writes as. */
export const ADMIN = 1;
export const ADMIN_ACTOR = userActor(ADMIN);

/** An admin console test world: an in-memory database, an enrolled admin, a scratch media directory. */
export function setupAdminWorld(): { cleanup: () => void; mediaDir: string } {
	const mediaDir = mkdtempSync(path.join(tmpdir(), 'arena-admin-media-'));
	stubAuthEnv({ DATABASE_PATH: ':memory:', MEDIA_DIR: mediaDir });
	closeDb();
	migrateDb(db());
	enrolAdmin(db(), ADMIN);
	return {
		mediaDir,
		cleanup: () => {
			closeDb();
			vi.unstubAllEnvs();
			rmSync(mediaDir, { recursive: true, force: true });
		}
	};
}

/** A session of the admin, with a step-up that counts for five more minutes, or none. */
export function sessionToken(verified: boolean): string {
	const now = Date.now();
	const { token, id } = adminSession(db(), ADMIN, now);
	if (verified) {
		db()
			.$client.prepare('update session set admin_verified_until = ? where id = ?')
			.run(now + 5 * 60_000, id);
	}
	return token;
}

export type Sent = {
	/** Did the request get past the hook to the route? */
	reached: boolean;
	/** The hook's own answer when it refused the request. */
	status: number;
	/** What the action returned (a plain object or an `ActionFailure`). */
	result: unknown;
	/** What the action threw: a redirect or an HTTP error. */
	redirect?: { status: number; location: string };
	error?: { status: number; body: App.Error };
};

export type Send = {
	url: string;
	route: string;
	form?: Record<string, string>;
	body?: FormData;
	verified?: boolean;
	origin?: string | null;
	method?: 'GET' | 'POST';
};

type Handler = (event: RequestEvent) => unknown;

/** Sends a request through the real `handle` hook and, if it gets through, runs the route's handler. */
export async function send(run: Handler, input: Send): Promise<Sent> {
	const method = input.method ?? 'POST';
	const made = makeEvent({
		url: `${ORIGIN}${input.url}`,
		route: input.route,
		method,
		headers: {
			cookie: `__Host-session=${sessionToken(input.verified ?? true)}`,
			...(method === 'GET' || input.origin === null
				? {}
				: { origin: input.origin ?? ORIGIN, 'sec-fetch-site': 'same-origin' })
		},
		form: input.body ? undefined : method === 'GET' ? undefined : (input.form ?? {})
	});
	if (input.body) {
		(made.event as { request: Request }).request = new Request(made.event.request.url, {
			method,
			headers: made.event.request.headers,
			body: input.body
		});
	}
	const sent: Sent = { reached: false, status: 0, result: undefined };
	const response = await handle({
		event: made.event,
		resolve: (async () => {
			sent.reached = true;
			try {
				sent.result = await run(made.event);
			} catch (thrown) {
				if (isRedirect(thrown)) {
					sent.redirect = { status: thrown.status, location: thrown.location };
				} else if (isHttpError(thrown)) {
					sent.error = { status: thrown.status, body: thrown.body };
				} else {
					throw thrown;
				}
			}
			return new Response('ok');
		}) as Parameters<typeof handle>[0]['resolve']
	});
	sent.status = response.status;
	return sent;
}

/** The data of an `ActionFailure` (or the object an action returned). */
export const dataOf = (result: unknown): Record<string, unknown> => {
	const value = result as { data?: Record<string, unknown> } & Record<string, unknown>;
	return (value?.data ?? value) as Record<string, unknown>;
};
export const statusOf = (result: unknown): number | undefined =>
	(result as { status?: number } | undefined)?.status;

export const auditActions = (): string[] =>
	(
		db().$client.prepare('select action from audit_log order by seq').all() as {
			action: string;
		}[]
	).map((row) => row.action);
