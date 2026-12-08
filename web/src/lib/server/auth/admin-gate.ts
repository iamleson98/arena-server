import { ENROL_PATH, VERIFY_PATH } from '../../admin-paths.ts';
import { STEP_UP_ROUTES, adminRouteKind, isAdminRouteId } from './admin-routes.ts';
import { refusal } from './refusal.ts';
import type { AuthSession, AuthUser } from './roles.ts';
import { hasPermission, isStepUpFresh } from './roles.ts';
import { canonicalAdminPath, isAdminPath } from './session-paths.ts';
import { stepUpLocation } from './stepup/redirect.ts';

const READ_ONLY = new Set(['GET', 'HEAD']);

/**
 * Fallback for a caller that has no route id (a unit test, a tool): the path decides. Finalist
 * evidence is `/admin/seasons/<id>/finalists*` and `/admin/evidence*`, with or without a
 * language prefix, any case. The hook never uses this: it passes `event.route.id`.
 */
const EVIDENCE_PATH = /^(\/(en|vi))?\/admin\/(seasons\/[^/]+\/finalists|evidence)/i;
const STEP_UP_PATHS: ReadonlySet<string> = new Set([VERIFY_PATH, ENROL_PATH]);

export type GateRequest = {
	method: string;
	pathname: string;
	search?: string;
	headers?: Pick<Headers, 'get'>;
	/**
	 * `event.route.id`: a string for a matched route, `null` when no route matched. `undefined`
	 * (not passed) falls back to the path rules above.
	 */
	routeId?: string | null;
};

/** The Access identity each admin must come with (`ADMIN_ACCESS_EMAILS`); only while the gate is on. */
export type AccessEmails = ReadonlyMap<string, string>;

/** Looked up only for a signed-in admin, so a non-admin request never reads that configuration. */
export type AccessEmailsSource = () => AccessEmails | undefined;

/** A browser navigation (a person following a link), as opposed to a `fetch` for data or JSON. */
const isNavigation = (headers: GateRequest['headers']): boolean =>
	headers?.get('sec-fetch-mode') === 'navigate' ||
	(headers?.get('accept') ?? '').includes('text/html');

/** Does a GET of this request show evidence (so needs a step-up)? Deny by default. */
function readsEvidence(request: GateRequest): boolean {
	const { routeId } = request;
	if (routeId === null) return true; // an /admin-looking path that matched no route
	if (routeId !== undefined) return adminRouteKind(routeId) === 'evidence';
	const canonical = canonicalAdminPath(request.pathname);
	return canonical === undefined || EVIDENCE_PATH.test(canonical);
}

/** Is this POST one of the two that EARN a step-up? Exact route (or exact path as a fallback). */
function earnsStepUp(request: GateRequest): boolean {
	if (request.method !== 'POST') return false;
	if (request.routeId !== undefined) {
		return request.routeId !== null && STEP_UP_ROUTES.has(request.routeId);
	}
	const canonical = canonicalAdminPath(request.pathname);
	return canonical !== undefined && STEP_UP_PATHS.has(canonical);
}

/**
 * Deny-by-default gate for everything under `/admin/**`, applied by `hooks.server.ts` before
 * any route code runs: the caller must hold `admin:access` (and, when `ADMIN_ACCESS_EMAILS` is
 * set and the Access gate is on, come through Cloudflare Access as their own email), and a
 * step-up that has not expired is needed for every request that is not a GET or HEAD (except
 * the POSTs of the step-up and enrolment routes themselves) and for reading evidence routes.
 * Routes are classified by the router's route id (`admin-routes.ts`); an unlisted route is
 * `evidence`. A navigation that lacks the step-up is sent to `/admin/verify` and back; a
 * form-action fetch gets SvelteKit's `{type:'error'}` body; anything else a 403 JSON with
 * `code: 'step_up_required'`. Routes keep calling `requireAdmin` as a second layer.
 */
export function adminGate(
	request: GateRequest,
	locals: { user: AuthUser | null; session: AuthSession | null; accessEmail?: string | null },
	now: number,
	accessEmails?: AccessEmailsSource
): Response | null {
	if (!isAdminPath(request.pathname) && !isAdminRouteId(request.routeId)) return null;
	const { user, session } = locals;
	const { headers } = request;
	if (!user || !session) return refusal(headers, 401, 'unauthenticated');
	if (!hasPermission(user, 'admin:access')) return refusal(headers, 403, 'forbidden');
	const emails = accessEmails?.();
	if (emails && emails.size > 0) {
		const required = emails.get(user.lichessId);
		if (!required || locals.accessEmail?.toLowerCase() !== required) {
			return refusal(headers, 403, 'forbidden');
		}
	}
	if (isStepUpFresh(session, now)) return null;

	if (!READ_ONLY.has(request.method)) {
		return earnsStepUp(request) ? null : refusal(headers, 403, 'step_up_required');
	}
	if (!readsEvidence(request)) return null;
	if (isNavigation(headers)) {
		return new Response(null, {
			status: 303,
			headers: {
				location: stepUpLocation({
					pathname: request.pathname,
					search: request.search ?? ''
				})
			}
		});
	}
	return refusal(headers, 403, 'step_up_required');
}
