import { isActionFailure, isHttpError, isRedirect, type RequestEvent } from '@sveltejs/kit';
import { handle } from '../../src/hooks.server.ts';
import { actions as guardianActions } from '../../src/routes/[[lang=lang]]/guardian/+page.server.ts';
import { actions as meActions } from '../../src/routes/[[lang=lang]]/me/+page.server.ts';
import { actions as resetActions } from '../../src/routes/[[lang=lang]]/reset/+page.server.ts';
import { actions as signinActions } from '../../src/routes/[[lang=lang]]/signin/+page.server.ts';
import { actions as googleSignupActions } from '../../src/routes/[[lang=lang]]/signup/google/+page.server.ts';
import { actions as signupActions } from '../../src/routes/[[lang=lang]]/signup/+page.server.ts';
import { actions as verifyActions } from '../../src/routes/[[lang=lang]]/verify/+page.server.ts';
import { GET as account } from '../../src/routes/api/me/account/+server.ts';
import { GET as me } from '../../src/routes/api/me/+server.ts';
import { GET as googleCallback } from '../../src/routes/auth/google/callback/+server.ts';
import { POST as googleStart } from '../../src/routes/auth/google/+server.ts';
import { POST as logoutAll } from '../../src/routes/auth/logout-all/+server.ts';
import { POST as logout } from '../../src/routes/auth/logout/+server.ts';
import { ORIGIN, makeEvent, type CookieWrite, type EventInit } from './harness.ts';

type Handler = (event: RequestEvent) => unknown;
const ROUTES: Record<string, { id: string; run: Handler }> = {
	'POST /auth/google': { id: '/auth/google', run: googleStart as Handler },
	'GET /auth/google/callback': { id: '/auth/google/callback', run: googleCallback as Handler },
	'GET /api/me': { id: '/api/me', run: me as Handler },
	'GET /api/me/account': { id: '/api/me/account', run: account as Handler },
	'POST /auth/logout': { id: '/auth/logout', run: logout as Handler },
	'POST /auth/logout-all': { id: '/auth/logout-all', run: logoutAll as Handler }
};

type Actions = Record<string, (event: never) => unknown>;
/** Form actions by page: `POST /signup?/request` runs `request`, a bare POST runs `default`. */
const PAGES: Record<string, { id: string; actions: Actions }> = {
	'/signin': { id: '/[[lang=lang]]/signin', actions: signinActions },
	'/signup': { id: '/[[lang=lang]]/signup', actions: signupActions },
	'/signup/google': { id: '/[[lang=lang]]/signup/google', actions: googleSignupActions },
	'/verify': { id: '/[[lang=lang]]/verify', actions: verifyActions },
	'/guardian': { id: '/[[lang=lang]]/guardian', actions: guardianActions },
	'/reset': { id: '/[[lang=lang]]/reset', actions: resetActions },
	'/me': { id: '/[[lang=lang]]/me', actions: meActions }
};

/** What SvelteKit answers an enhanced form POST with, simplified: the result as JSON. */
async function runAction(page: { actions: Actions }, url: URL, event: RequestEvent) {
	const name = url.search.startsWith('?/') ? url.search.slice(2) : 'default';
	const action = page.actions[name];
	if (!action) return Response.json({ type: 'error' }, { status: 404 });
	const result = await action(event as never);
	if (isActionFailure(result)) {
		return Response.json(
			{ type: 'failure', status: result.status, data: result.data },
			{ status: result.status }
		);
	}
	return Response.json({ type: 'success', data: result ?? null });
}

/** A thrown redirect or HTTP error as the response SvelteKit would send. */
function asResponse(thrown: unknown): Response {
	if (isRedirect(thrown)) {
		return new Response(null, {
			status: thrown.status,
			headers: { location: thrown.location }
		});
	}
	if (isHttpError(thrown)) return Response.json(thrown.body, { status: thrown.status });
	throw thrown;
}

/** What SvelteKit puts in a `Set-Cookie` header for a `cookies.set` / `cookies.delete` call. */
function serialize({ name, value, options }: CookieWrite, deleted: boolean): string {
	const parts = [`${name}=${deleted ? '' : (value ?? '')}`, `Path=${String(options.path)}`];
	if (deleted) parts.push('Max-Age=0');
	else if (options.maxAge !== undefined) parts.push(`Max-Age=${String(options.maxAge)}`);
	if (options.httpOnly) parts.push('HttpOnly');
	if (options.secure) parts.push('Secure');
	if (options.sameSite) parts.push('SameSite=Lax');
	return parts.join('; ');
}

export type Visit = {
	response: Response;
	/** The raw `Set-Cookie` headers of the response. */
	setCookies: string[];
};

/**
 * A browser in front of the real `handle` hook and the real route handlers: it keeps a cookie
 * jar from `Set-Cookie`, follows nothing by itself (redirects are returned), and sends the
 * `Origin` and fetch-metadata headers a browser would.
 */
export class Browser {
	readonly jar = new Map<string, string>();
	readonly visits: { method: string; path: string; setCookies: string[] }[] = [];

	async request(
		path: string,
		init: {
			method?: string;
			form?: Record<string, string>;
			navigate?: boolean;
			ip?: string;
			origin?: string;
		} = {}
	): Promise<Visit> {
		const method = init.method ?? 'GET';
		const url = new URL(path, ORIGIN);
		const headers: Record<string, string> = {
			'sec-fetch-site': 'same-origin',
			'sec-fetch-mode': init.navigate === false ? 'cors' : 'navigate'
		};
		if (method !== 'GET') headers.origin = init.origin ?? ORIGIN;
		if (init.origin && init.origin !== ORIGIN) headers['sec-fetch-site'] = 'cross-site';
		if (this.jar.size > 0) {
			headers.cookie = [...this.jar].map(([name, value]) => `${name}=${value}`).join('; ');
		}
		const eventInit: EventInit = { url: url.toString(), method, headers, form: init.form };
		if (init.ip) eventInit.ip = init.ip;
		const key = `${method} ${url.pathname}`;
		const page = method === 'POST' ? PAGES[url.pathname] : undefined;
		const made = makeEvent({ ...eventInit, route: page?.id ?? ROUTES[key]?.id ?? '/x' });
		const response = await handle({
			event: made.event,
			resolve: (async () => {
				const route = ROUTES[key];
				if (page) return runAction(page, url, made.event).catch(asResponse);
				if (!route)
					return new Response('<html></html>', {
						headers: { 'content-type': 'text/html' }
					});
				try {
					return (await route.run(made.event)) as Response;
				} catch (thrown) {
					return asResponse(thrown);
				}
			}) as Parameters<typeof handle>[0]['resolve']
		});
		const setCookies = [
			...made.set.map((cookie) => serialize(cookie, false)),
			...made.deleted.map((cookie) => serialize(cookie, true))
		];
		for (const header of setCookies) response.headers.append('set-cookie', header);
		for (const cookie of made.set) this.jar.set(cookie.name, cookie.value ?? '');
		for (const cookie of made.deleted) this.jar.delete(cookie.name);
		this.visits.push({ method, path: url.pathname, setCookies });
		return { response, setCookies };
	}
}
