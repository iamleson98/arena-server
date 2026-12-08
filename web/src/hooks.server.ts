import type { Handle, HandleServerError } from '@sveltejs/kit/hooks';
import { DEFAULT_LOCALE, isLocale, localeInfo } from '#lib/i18n/locales.js';
import {
	accessEmailPolicy,
	accessGate,
	adminGate,
	allowedOrigin,
	assertStartup,
	attachSession,
	auditAccessGateOff,
	checkRequestOrigin,
	refusal,
	safeErrorMessage
} from '#lib/server/auth/index.js';
import { applyCacheRules, applySecurityHeaders } from '#lib/server/http/headers.js';
import { preloadAsset } from '#lib/server/http/preload.js';
import { db } from '#lib/server/db/index.js';
import { logger } from '#lib/server/http/logger.js';

/**
 * Refuses to start a production-like process that is not the supported shape (loopback,
 * `CF-Connecting-IP`, normalised ORIGIN), then starts the sync engine only when
 * `SYNC_ENABLED=true`; stops it on adapter-node's shutdown event.
 */
export const init = async (): Promise<void> => {
	assertStartup(process.env);
	// a window without the Access gate (ADMIN_ACCESS_GATE_OFF_UNTIL) is written to the audit log
	auditAccessGateOff(db(), process.env, Date.now());
	if (process.env.SYNC_ENABLED !== 'true') return;
	const { startSync, stopSync } = await import('#lib/server/sync/runtime.js');
	// A held lock (another instance) only means no sync here: the portal keeps serving the mirror.
	if (startSync()) process.on('sveltekit:shutdown', () => stopSync());
};

export const handle: Handle = async ({ event, resolve }) => {
	const started = performance.now();
	const requestId = crypto.randomUUID();
	event.locals.requestId = requestId;
	event.locals.hasSession = false;
	event.locals.user = null;
	event.locals.session = null;
	event.locals.accessEmail = null;

	const decision = checkRequestOrigin(
		event.request,
		allowedOrigin(process.env, event.url.origin)
	);
	// The independent second gate: /admin/** needs a valid Cloudflare Access assertion before
	// the session is even read (a stolen session cookie alone does not reach the console).
	const accessDenied = decision.ok
		? await accessGate(event.request, event.url.pathname, event.locals, Date.now())
		: null;
	let response: Response;
	if (!decision.ok) {
		response = refusal(event.request.headers, 403, 'forbidden');
	} else if (accessDenied) {
		response = accessDenied;
	} else {
		try {
			attachSession(event);
		} catch (error) {
			// Fail closed: the request stays anonymous and its response is never cacheable.
			event.locals.hasSession = true;
			event.locals.user = null;
			event.locals.session = null;
			logger.error(
				{ requestId, detail: safeErrorMessage(error) },
				'could not resolve the session'
			);
		}
		// Deny by default: nothing under /admin/** runs without admin:access, and no mutation
		// there runs without a fresh step-up (routes still call requireAdmin as a second layer).
		const denied = adminGate(
			{
				method: event.request.method,
				pathname: event.url.pathname,
				search: event.url.search,
				headers: event.request.headers,
				// the router's own answer decides what a route is (admin-routes.ts), not the path
				routeId: event.route.id
			},
			event.locals,
			Date.now(),
			() => accessEmailPolicy()
		);
		if (denied) {
			response = denied;
		} else {
			const lang = localeInfo(
				isLocale(event.params.lang) ? event.params.lang : DEFAULT_LOCALE
			).hreflang;
			response = await resolve(event, {
				transformPageChunk: ({ html }) => html.replace('%lang%', lang),
				preload: preloadAsset
			});
		}
	}

	applyCacheRules({
		method: event.request.method,
		pathname: event.url.pathname,
		status: response.status,
		hasSession: event.locals.hasSession,
		headers: response.headers,
		dataRequest: event.isDataRequest
	});
	applySecurityHeaders(response.headers);
	response.headers.set('X-Request-Id', requestId);

	// The route pattern only (an invitation link `/join/<code>` has a secret in its path): never
	// the path, query string, cookies, tokens or an IP.
	logger.info({
		requestId,
		method: event.request.method,
		route: event.route.id ?? 'unmatched',
		status: response.status,
		durationMs: Math.round(performance.now() - started)
	});
	return response;
};

/** Unexpected errors: a scrubbed message and the route pattern, never the path, query string or a stack. */
export const handleError: HandleServerError = ({ kind, error, event }) => {
	if (kind !== 'unknown') return;
	logger.error(
		{
			requestId: event.locals.requestId,
			route: event.route.id ?? 'unmatched',
			detail: safeErrorMessage(error)
		},
		'unhandled error'
	);
};
