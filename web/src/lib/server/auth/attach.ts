import type { RequestEvent } from '@sveltejs/kit';
import { db } from '../db/index.ts';
import { adminIds, deployment } from './config.ts';
import { SESSION_COOKIE_NAMES, cookieOptions, readCookie } from './cookies.ts';
import { resolveSession } from './sessions.ts';
import { isAdminPath, resolvesSession } from './session-paths.ts';

type AttachEvent = Pick<RequestEvent, 'request' | 'locals' | 'cookies' | 'url'>;

const READ_ONLY = new Set(['GET', 'HEAD']);

/**
 * Resolves `locals.user` and `locals.session`, only for a request that carries a session
 * cookie and whose path needs one (`resolvesSession`): anonymous requests and public polls
 * never reach the database. A request that carried the cookie counts as having read a session
 * (`hasSession`), which makes its response `no-store`, whatever the outcome. A cookie that no
 * longer maps to a live session is cleared (on a navigation or a state-changing request only). The session cookie itself is never re-sent here:
 * it is set once, at sign-in, and sliding happens server-side (and only on navigations and
 * state-changing requests, so a polling tab cannot keep a session alive).
 */
export function attachSession(event: AttachEvent, now: number = Date.now()): void {
	const { pathname } = event.url;
	const header = event.request.headers.get('cookie');
	if (!header || !resolvesSession(pathname)) return;
	if (!SESSION_COOKIE_NAMES.some((name) => header.includes(name))) return;
	const config = deployment();
	const name = config.cookieNames.session;
	const token = readCookie(header, name);
	if (token === null) return;

	event.locals.hasSession = true;
	const { method, headers } = event.request;
	const personal = !READ_ONLY.has(method) || headers.get('sec-fetch-mode') === 'navigate';
	const resolved = resolveSession(db(), token, adminIds(), now, {
		slide: personal,
		adminPath: isAdminPath(pathname)
	});
	if (resolved.status === 'invalid') {
		// Only a person's own request forgets the cookie. A background fetch that carries the
		// pre-rotation token (the step-up swaps it) must not delete the new cookie the browser
		// has just been given.
		if (personal) event.cookies.delete(name, cookieOptions(config));
		return;
	}
	event.locals.user = resolved.user;
	event.locals.session = resolved.session;
}
