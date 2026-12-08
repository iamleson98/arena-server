import { error, redirect } from '@sveltejs/kit';
import { ADMIN_HOME, ENROL_PATH, VERIFY_PATH } from '../../../admin-paths.ts';
import { safeReturnTo } from '../return-to.ts';

export { ADMIN_HOME, ENROL_PATH, VERIFY_PATH };

/** `/admin/verify?returnTo=<this page>`: the step-up page that sends the admin back here. */
export const stepUpLocation = (target: { pathname: string; search: string }): string =>
	`${VERIFY_PATH}?returnTo=${encodeURIComponent(target.pathname + target.search)}`;

/**
 * For a `load` (GET) or an endpoint that finds the step-up missing or expired: a navigation is
 * sent to the step-up page (303, back to where it was), anything else gets a 403 whose body
 * carries `code: 'step_up_required'` for the UI. In a form action the thrown error reaches an
 * enhanced form as SvelteKit's `{type:'error'}` result, which `adminEnhance` turns into the
 * step-up dialog; a failure (`fail()`) must never carry this code: it would read as a success.
 */
export function stepUpRedirect(event: {
	request: { method: string };
	url: { pathname: string; search: string };
}): never {
	if (event.request.method === 'GET' || event.request.method === 'HEAD') {
		redirect(303, stepUpLocation(event.url));
	}
	error(403, { message: 'Step-up verification required', code: 'step_up_required' });
}

const STEP_UP_PAGES = new Set([VERIFY_PATH, ENROL_PATH]);

/**
 * The same-origin path to land on after a step-up: `safeReturnTo` decides what is safe, and
 * the step-up and enrolment pages themselves (a loop) and "nothing usable" go to the admin home.
 */
export function stepUpLanding(raw: unknown): string {
	const path = safeReturnTo(raw);
	if (path === '/') return ADMIN_HOME;
	let pathname = path.split('?')[0]!;
	try {
		pathname = decodeURIComponent(pathname);
	} catch {
		return ADMIN_HOME;
	}
	return STEP_UP_PAGES.has(pathname.toLowerCase().replace(/\/+$/, '')) ? ADMIN_HOME : path;
}
