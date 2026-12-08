/**
 * What each `/admin/**` route is, keyed by its SvelteKit route id (`event.route.id`: the router's
 * own answer, so no spelling of a path can dodge it):
 *
 * - `open`: a console page whose GET shows no finalist evidence (a step-up is still needed for
 *   every mutation, by the gate and by `requireAdmin({ stepUp: true })` in the action).
 * - `evidence`: a page or endpoint that can show finalist evidence or other personal data
 *   behind a prize decision: even READING it needs a fresh step-up.
 *
 * A route id that is missing here, and a path under `/admin` that matches no route at all
 * (`route.id === null`), is treated as `evidence`: deny by default. The route-inventory test
 * (`tests/auth/stepup-routes.test.ts`) fails, and says which line to add, when a route under
 * `src/routes/admin` has no entry. One entry per line, kept sorted, so concurrent edits merge.
 */
export type AdminRouteKind = 'open' | 'evidence';

export const ADMIN_ROUTES: Readonly<Record<string, AdminRouteKind>> = {
	'/admin': 'open',
	'/admin/announcements': 'open',
	'/admin/appeals': 'evidence',
	'/admin/audit': 'evidence',
	'/admin/enrol': 'open',
	'/admin/flags': 'evidence',
	'/admin/participants': 'evidence',
	'/admin/review': 'open',
	'/admin/review/[seasonId]': 'evidence',
	'/admin/rules': 'open',
	'/admin/seasons': 'open',
	'/admin/seasons/[id]': 'open',
	'/admin/seasons/new': 'open',
	'/admin/settings': 'open',
	'/admin/sponsors': 'open',
	'/admin/sponsors/[id]': 'open',
	'/admin/sponsors/new': 'open',
	'/admin/stepup-check': 'open',
	'/admin/sync': 'open',
	'/admin/tournaments': 'open',
	'/admin/verify': 'open'
};

/** The two routes whose POST earns a step-up and so cannot require one. */
export const STEP_UP_ROUTES: ReadonlySet<string> = new Set(['/admin/enrol', '/admin/verify']);

export const isAdminRouteId = (routeId: string | null | undefined): boolean =>
	typeof routeId === 'string' && /^\/(\[\[lang(=lang)?\]\]\/)?admin(\/|$)/.test(routeId);

/** `evidence` for anything not listed: a new route is guarded until it is classified. */
export const adminRouteKind = (routeId: string): AdminRouteKind =>
	Object.hasOwn(ADMIN_ROUTES, routeId) ? ADMIN_ROUTES[routeId]! : 'evidence';
