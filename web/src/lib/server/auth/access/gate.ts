import { logger } from '../../http/logger.ts';
import { adminIds } from '../config.ts';
import { refusal } from '../refusal.ts';
import { safeErrorMessage } from '../scrub.ts';
import { isAdminPath } from '../session-paths.ts';
import { accessEmails, accessGateSettings, type AccessSettings } from './settings.ts';
import { AccessVerifier } from './verifier.ts';

export const ACCESS_HEADER = 'cf-access-jwt-assertion';

let current: { key: string; verifier: AccessVerifier } | undefined;

/** One verifier (and so one key cache) per configuration, for the life of the process. */
function verifierFor(settings: Extract<AccessSettings, { mode: 'on' }>): AccessVerifier {
	const key = `${settings.teamDomain}|${settings.aud}`;
	if (current?.key !== key) current = { key, verifier: new AccessVerifier(settings) };
	return current.verifier;
}

/** Forgets the cached keys (tests, and a deployment that changes its Access application). */
export const resetAccessGate = (): void => {
	current = undefined;
};

type Env = Record<string, string | undefined>;

/**
 * The independent second gate on every `/admin/**` request, ahead of the session and before any
 * route code: a valid Cloudflare Access assertion or a 403. On success the Access identity
 * (`email`) is left in `locals.accessEmail` for the audit log. With the gate off (a dev server,
 * or the `ADMIN_ACCESS_GATE_OFF_UNTIL` window) nothing is checked. A configuration that cannot be
 * read fails closed (503), as does an unreachable key set once the cache is too old. An
 * assertion without an email (a service token) is refused unless
 * `ADMIN_ACCESS_ALLOW_SERVICE_TOKENS=true`.
 */
export async function accessGate(
	request: Request,
	pathname: string,
	locals: { accessEmail: string | null },
	now: number,
	env: Env = process.env
): Promise<Response | null> {
	if (!isAdminPath(pathname)) return null;
	let settings: AccessSettings;
	try {
		settings = accessGateSettings(env, now);
		// the ADMIN_ACCESS_EMAILS map is part of the gate: a broken one fails closed too
		if (settings.mode === 'on') accessEmails(env, adminIds(env));
	} catch (error) {
		logger.error({ detail: safeErrorMessage(error) }, 'the Access gate is misconfigured');
		return refusal(request.headers, 503, 'unavailable');
	}
	if (settings.mode === 'off') return null;
	const verdict = await verifierFor(settings).verify(request.headers.get(ACCESS_HEADER), now);
	if (!verdict.ok) {
		logger.warn(
			{ reason: verdict.reason },
			'refused a request without a valid Cloudflare Access assertion'
		);
		return verdict.reason === 'keys_unavailable'
			? refusal(request.headers, 503, 'unavailable')
			: refusal(request.headers, 403, 'forbidden');
	}
	if (verdict.email === null && !settings.allowServiceTokens) {
		logger.warn({ reason: 'no_email' }, 'refused a Cloudflare Access service token');
		return refusal(request.headers, 403, 'forbidden');
	}
	locals.accessEmail = verdict.email;
	return null;
}

/**
 * The `ADMIN_ACCESS_EMAILS` map to enforce in `adminGate`: only while the Access gate is on, and
 * `undefined` when the variable is unset. Throws `AuthConfigError` for a broken map (call it
 * after `accessGate`, which has already refused such a request).
 */
export function accessEmailPolicy(
	env: Env = process.env,
	now: number = Date.now()
): ReadonlyMap<number, string> | undefined {
	return accessGateSettings(env, now).mode === 'on'
		? accessEmails(env, adminIds(env))
		: undefined;
}
